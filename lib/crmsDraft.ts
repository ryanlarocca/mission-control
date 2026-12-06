import { fetchContactThread, formatThreadForPrompt } from "@/lib/relationship-messages"
import type { ThreadMessage } from "@/lib/relationship-messages"
import fs from "fs"
import { getLeadsClient } from "@/lib/leads"
import { completeText, SONNET } from "@/lib/llm"

// The Relationships drafting engine (moved here from
// app/api/crms/generate/route.ts on 2026-12-06 so the warm text round drafts
// with the same prompts, voice examples and text thread; the route is now a
// thin wrapper and behaves exactly as before).
//
// Sonnet 5 via the Anthropic SDK since 2026-09-09 (was Sonnet 4.5 through
// OpenRouter — the last thing still billing that account).
const MODEL = SONNET
const DATA_DIR = "/Users/ryanlarocca/Projects/PROJECTS/comprehensive-relationship-management/data"
const PREFS_FILE = `${DATA_DIR}/modality_prefs.json`

// ── Type system ────────────────────────────────────────────────────────────

type ContactType = "Agent" | "Personal" | "Vendor" | "PM" | "Investor" | "PrivateMoney" | "Seller"
type Modality = "Familiar" | "Reconnect" | "ColdReintro" | "Portfolio" | "CatchUp" | "CheckIn" | "Referral"

const MODALITIES_BY_TYPE: Record<ContactType, Modality[]> = {
  Agent:    ["Familiar", "Reconnect", "ColdReintro", "CatchUp"],
  Vendor:   ["Referral", "Familiar", "Reconnect", "ColdReintro", "CatchUp"],
  Investor: ["Familiar", "Reconnect", "ColdReintro", "CatchUp"],
  PrivateMoney: ["Familiar", "Reconnect", "ColdReintro", "CatchUp"],
  Seller:   ["Familiar", "Reconnect", "ColdReintro", "CatchUp"],
  PM:       ["Portfolio", "Reconnect", "ColdReintro", "CatchUp"],
  Personal: ["CatchUp", "CheckIn", "Reconnect"],
}

const DEFAULT_MODALITY: Record<ContactType, Modality> = {
  Agent: "Reconnect", Vendor: "Referral", Investor: "Reconnect", Seller: "Reconnect",
  PM: "Portfolio", Personal: "CheckIn", PrivateMoney: "Reconnect",
}

const LEGACY_MODALITY_MAP: Record<string, Modality> = {
  Direct:        "Reconnect",
  Collaborative: "Reconnect",
  "Check-in":    "ColdReintro",
  Casual:        "Familiar",
  "Cold Reintro":"ColdReintro",
  "Catch Up":    "CatchUp",
  "Check In":    "CheckIn",
}

function normalizeType(t: unknown): ContactType {
  if (typeof t !== "string") return "Agent"
  const s = t.trim()
  if (s === "Property Manager") return "PM"
  if (s === "Personal Contact") return "Personal"
  if (s === "Private Money" || s === "Private money") return "PrivateMoney"
  if (s === "Agent" || s === "Personal" || s === "Vendor" || s === "PM" || s === "Investor" || s === "PrivateMoney" || s === "Seller") return s
  return "Agent"
}

function normalizeModality(m: unknown, type: ContactType): Modality {
  const allowed = MODALITIES_BY_TYPE[type]
  if (typeof m === "string") {
    if ((allowed as string[]).includes(m)) return m as Modality
    const mapped = LEGACY_MODALITY_MAP[m]
    if (mapped && (allowed as string[]).includes(mapped)) return mapped
  }
  return DEFAULT_MODALITY[type]
}

// ── Intent × Familiarity (the new two-knob model) ───────────────────────────
// The UI used to offer 3 near-identical modalities (Familiar/Reconnect/
// ColdReintro) that all produced the same message. They collapse into two
// orthogonal choices:
//   Intent      — what Ryan wants from the message (just catching up vs
//                 working a deal vs a referral ask).
//   Familiarity — does the contact know Ryan? Controls only the OPENER
//                 (self-intro or not). Defaults are derived from contact
//                 history in the UI; Ryan can override.
// These map onto the existing internal Modality enum so voice-narrowing,
// logging, and prefs keep working unchanged.
type Intent = "CatchUp" | "Deal" | "Referral" | "Portfolio"
type Familiarity = "Knows" | "Reintro"

function normalizeIntent(v: unknown): Intent | null {
  return v === "CatchUp" || v === "Deal" || v === "Referral" || v === "Portfolio" ? v : null
}
function normalizeFamiliarity(v: unknown, everContacted: boolean): Familiarity {
  if (v === "Knows" || v === "Reintro") return v
  return everContacted ? "Knows" : "Reintro" // sensible default; UI normally sends an explicit value
}

// (type, intent, familiarity) → canonical Modality used for prompt lookup,
// voice few-shot, and logging.
function resolveModality(type: ContactType, intent: Intent, familiarity: Familiarity): Modality {
  if (type === "Personal") return "CatchUp"
  if (type === "Vendor") return intent === "Referral" ? "Referral" : "Familiar"
  if (type === "PM") return intent === "CatchUp" ? "CatchUp" : "Portfolio"
  // Business types (Agent, Investor, Seller, PrivateMoney):
  if (intent === "CatchUp") return "CatchUp"
  return familiarity === "Knows" ? "Familiar" : "ColdReintro" // Deal: warm vs reintro opener
}

// Authoritative opener directive injected into every prompt. This is what lets
// the single "Deal/Reintro" path cover both the old Reconnect and ColdReintro
// cases — the model decides "been a while" vs "saved your contact" from the
// notes, instead of us maintaining two separate templates.
const FAMILIARITY_RULE: Record<Familiarity, string> = {
  Knows: `RELATIONSHIP: {name} knows Ryan. Do NOT introduce him or explain who he is ("this is Ryan LaRocca", "I'm an investor in the Bay Area") — open warm, first name only, like texting someone you already know.

`,
  Reintro: `RELATIONSHIP: {name} may not remember Ryan. Open with "Hey {name}, this is Ryan LaRocca." If the notes show genuine prior history, it's fine to note it's been a while; otherwise just say you had their contact saved. One short line of reintroduction — no long backstory.

`,
}

// ── Prompts ────────────────────────────────────────────────────────────────

// Keyed by `${type}_${modality}`. Lookup falls back to Agent_<modality> for
// types without dedicated prompts (Investor, Seller). Vendor has its own —
// agent-style real-estate prospecting language is wrong for vendor contacts.
const PROMPTS: Record<string, string> = {
  Agent_Familiar: `Write a short iMessage from Ryan LaRocca (Bay Area real estate investor) to {name}, an agent Ryan knows well.
Use these notes if anything is current and relevant: {notes}
Start with a genuine check-in — ask how they're doing, reference something from the notes if relevant. Then naturally work in that Ryan is an investor looking for a project or deal they could work on together. This is a warm message to someone Ryan has a real relationship with — it should sound like texting a colleague you like.
2-4 sentences. No sign-off, no emojis. Sound exactly like the voice examples above.`,

  Agent_Reconnect: `Write a short iMessage from Ryan LaRocca to {name}, an agent Ryan has spoken to before but it's been a while.
Open with "Hey {name}, this is Ryan LaRocca" or "Hey {name}, it's Ryan" depending on how familiar they are.
Use these notes if relevant: {notes}
Ryan is looking for properties to buy. Say it the plain, casual way he does in the voice examples — e.g. "looking to buy some homes around the South Bay", "looking for a project right now". Keep it short and human; do not dress it up into an investor pitch.
2-3 sentences max. No sign-off, no emojis. The voice examples are your style guide — match them exactly.`,

  Agent_ColdReintro: `Write a short iMessage from Ryan LaRocca to {name}. This is a cold reintroduction — Ryan has their contact saved but they don't really know each other.
Open with "Hey {name}, this is Ryan LaRocca."
Ryan is an investor looking to buy homes — describe it the plain, casual way the voice examples do ("an investor in the area looking to buy some homes"), not as an investor pitch.
Notes (use only if relevant): {notes}
End with a soft question like "Are you still active in real estate?" or similar.
2-3 sentences. No sign-off, no emojis. Match the voice examples exactly.`,

  Agent_CatchUp: `Write a short iMessage from Ryan LaRocca to {name}, someone in Ryan's real-estate network.
This is a genuine check-in — NOT a prospecting message. Ask how they're doing or how business is going; reference something current from the notes if there's anything good. Do NOT pitch, do NOT ask about deals or properties, do NOT mention that Ryan is buying. Just reconnect like a person.
Notes (use only if relevant): {notes}
1-3 sentences. No sign-off, no emojis. The voice examples are your style guide — match them exactly.`,

  PrivateMoney_CatchUp: `Write a short iMessage from Ryan LaRocca to {name}, a capital partner Ryan knows.
This is a genuine check-in — NOT a pitch. Ask how they're doing or what they've been up to. Do NOT bring up deals, partnering, or capital. Just reconnect warmly.
Notes (use only if relevant): {notes}
1-3 sentences. No sign-off, no emojis. The voice examples are your style guide — match them exactly.`,

  PrivateMoney_Familiar: `Write a short iMessage from Ryan LaRocca (Bay Area real estate investor) to {name}, a capital partner Ryan knows well — someone who has partnered with Ryan on real estate deals, or could. They know who Ryan is — do NOT open with "it's Ryan LaRocca" or any self-introduction.
Use these notes if anything is current and relevant: {notes}
Start with a genuine check-in, then naturally signal that Ryan is actively finding deals and would love to partner with them on a project. Warm and peer-to-peer — texting someone you do business with and like.
2-4 sentences. No sign-off, no emojis. Sound exactly like the voice examples above.`,

  PrivateMoney_Reconnect: `Write a short iMessage from Ryan LaRocca (Bay Area real estate investor) to {name}, a capital partner Ryan has spoken with before but it's been a while.
Open with "Hey {name}, it's Ryan LaRocca" or similar.
Use these notes for context on how they connected: {notes}
Ryan is actively buying investment properties (fixers, value-add) in the Bay Area and is looking for partners to put capital to work on deals — work that in naturally so they know exactly what Ryan is after.
2-3 sentences. No sign-off, no emojis. Match the voice examples exactly.`,

  PrivateMoney_ColdReintro: `Write a short iMessage from Ryan LaRocca (Bay Area real estate investor) to {name}. Ryan doesn't really know this person well — this is a reintroduction.
Open with "Hey {name}, this is Ryan LaRocca."
Briefly establish: investor buying fixers/value-add in the Bay Area, looking for capital partners to team up on deals.
Notes (use only if relevant): {notes}
Soft ask: whether they're still active investing or open to partnering on a project.
2-3 sentences. No sign-off, no emojis. Match the voice examples exactly.`,

  Vendor_Familiar: `Write a short iMessage from Ryan to {name}, a vendor/tradesperson Ryan has worked with and knows well. They know who Ryan is — do NOT open with "it's Ryan LaRocca" or any self-introduction.
Notes: {notes}
Tone: checking in on them personally and their work. Ask how they've been or how business is going. NOT a real estate prospecting message — no "deals", "properties coming up", or "anything interesting."
OK to softly signal Ryan may have work coming up soon.
2-3 sentences. No sign-off, no emojis. Match the voice examples exactly.`,

  Vendor_Reconnect: `Write a short iMessage from Ryan LaRocca to {name}, a vendor/tradesperson. It's been a while.
Open with "Hey {name}, it's Ryan LaRocca."
Notes: {notes}
Ask how their business has been, whether they're still taking on jobs. Ryan may have work coming up.
NOT a real estate prospecting message.
2-3 sentences. No sign-off, no emojis. Match the voice examples exactly.`,

  Vendor_ColdReintro: `Write a short iMessage from Ryan LaRocca to {name}, a vendor/tradesperson. This is a reintroduction.
Open with "Hey {name}, this is Ryan LaRocca."
Notes: {notes}
Ask whether they're still taking on work. Polite, a touch tentative.
NOT a real estate prospecting message.
2-3 sentences. No sign-off, no emojis. Match the voice examples exactly.`,

  Vendor_Referral: `Write a short iMessage from Ryan LaRocca (Bay Area real estate investor) to {name}, a vendor/tradesperson. This is a DIRECT referral ask — get straight to the point, no dancing around it, no "just checking in."
Open with "Hey {name}, it's Ryan LaRocca."
Notes (use only for light personalization if genuinely current — otherwise ignore): {notes}
Be straight: Ryan is actively buying properties in the Bay Area and pays a share of the profit on any referral that closes. Ask them to send any owner looking to sell — a fixer, a tired rental, an estate — Ryan's way.
Confident and direct, not salesy. 3-4 short sentences. No sign-off, no emojis. Match the voice examples exactly.`,

  PM_Portfolio: `Write a short iMessage from Ryan LaRocca (Bay Area investor) to {name}, a property manager.
Notes: {notes}
Ask if anything in their portfolio has come up for sale or any owners looking to sell.
1-3 sentences. No sign-off, no emojis. Match the voice examples exactly.`,

  Personal_CatchUp: `Write a short iMessage from Ryan to {name}, a close friend.
Notes: {notes}
This is NOT a business message. No deals, no real estate. Genuine "how are you" energy.
1-3 sentences. No sign-off, no emojis. Match the voice examples exactly.`,

  Personal_CheckIn: `Write a short iMessage from Ryan to {name}. They've drifted apart.
Notes: {notes}
Warm but not forced. "Thinking about you" energy. No business talk.
1-3 sentences. No sign-off, no emojis. Match the voice examples exactly.`,

  Personal_Reconnect: `Write a short iMessage from Ryan to {name}. They've lost touch but this is someone Ryan actually knows — do NOT open with "it's Ryan" or any self-introduction.
Notes: {notes}
Genuine, forward-looking. No business talk. No "I know it's been a while."
2-3 sentences. No sign-off, no emojis. Match the voice examples exactly.`,
}

const FALLBACKS: Record<string, string> = {
  Agent_Familiar: `Hey {first}, how are you? Was going through my phone and noticed we hadn't connected in a while — looking for a project right now, let me know if you come across anything.`,
  Agent_Reconnect: `Hey {first}, this is Ryan LaRocca — been a while since we last connected. I've been looking to buy some homes around the South Bay, wondering if you've seen anything worth looking at?`,
  Agent_ColdReintro: `Hey {first}, this is Ryan LaRocca — I had your contact saved from a while back and wanted to reintroduce myself. I'm an investor in the area looking to buy properties. Are you still active in real estate?`,
  PrivateMoney_Familiar: `Hey {first}, how have you been? I've been ramping up on the acquisition side and have a few deals in the works — would love to partner up on a project if the timing's right for you.`,
  PrivateMoney_Reconnect: `Hey {first}, it's Ryan LaRocca — it's been a minute. I'm actively buying investment properties in the Bay Area (fixers, value-add) and looking for capital partners on deals. Would love to catch up and see if there's a fit.`,
  PrivateMoney_ColdReintro: `Hey {first}, this is Ryan LaRocca — I had your contact saved from a while back and wanted to reintroduce myself.

I'm an investor in the Bay Area buying fixers and value-add properties, and I partner with folks looking to put their capital to work on deals. Are you still active investing?`,
  Vendor_Familiar: `Hey {first}, hope you've been staying busy. Been a minute since we had you out — how's the business?`,
  Vendor_Reconnect: `Hey {first}, it's Ryan LaRocca — appreciated the work you did for us a while back. How's the business been? I may have something coming up and wanted to see if you're still taking on jobs.`,
  Vendor_ColdReintro: `Hey {first}, this is Ryan LaRocca — I have your contact saved from a while back. Are you still taking on work these days?`,
  Vendor_Referral: `Hey {first}, it's Ryan LaRocca — I'm a real estate investor here in the Bay Area. I'll be straight with you: I'm actively buying properties, and I pay a share of the profit on any referral that closes. If you ever hear of an owner looking to sell — a fixer, a tired rental, an estate — send them my way. I'll make it worth your while.`,
  PM_Portfolio: `Hey {first}, it's Ryan LaRocca — I'm an investor in the Bay Area and I wanted to reach out. Do you have any properties in your portfolio where the owner might be looking to sell? Always looking for my next project.`,
  Agent_CatchUp: `Hey {first}, how are you? Been a minute — was thinking about you and figured I'd check in. How's everything going?`,
  PrivateMoney_CatchUp: `Hey {first}, how have you been? Been a while — just wanted to check in and see how everything's going on your end.`,
  PM_CatchUp: `Hey {first}, how are you? Been a minute — just checking in to see how things are going.`,
  Personal_CatchUp: `Hey {first}, been a minute — how have you been? We need to catch up soon.`,
  Personal_CheckIn: `Hey {first}, was just thinking about you — hope you're doing well. What have you been up to?`,
  Personal_Reconnect: `Hey {first}, it's Ryan — it's been way too long. Hope life has been treating you well. We should grab coffee or something and catch up.`,
}

function lookupPrompt(table: Record<string, string>, type: ContactType, modality: Modality): string {
  const direct = table[`${type}_${modality}`]
  if (direct) return direct
  // Vendor and Personal must never fall back to agent prompts — their copy
  // is fundamentally different (no real-estate prospecting language).
  if (type === "Vendor") {
    return table.Vendor_Reconnect || table.Vendor_ColdReintro || table.Vendor_Familiar || table.Agent_Reconnect
  }
  if (type === "Personal") {
    return table.Personal_CheckIn || table.Personal_CatchUp || table.Personal_Reconnect || table.Agent_Reconnect
  }
  // Private Money — capital-partner copy; never fall back to Agent prompts.
  if (type === "PrivateMoney") {
    return table.PrivateMoney_Reconnect || table.PrivateMoney_ColdReintro || table.PrivateMoney_Familiar || table.Agent_Reconnect
  }
  return table[`Agent_${modality}`] || table.Agent_Reconnect
}

// Prepended to every AI prompt. Keeps the model from referencing expired
// transactional details (old showings, unanswered texts, deals from years ago)
// that make the message feel stale or passive-aggressive.
const CONTEXT_FILTER_PREAMBLE = `CONTEXT FILTERING RULES (apply before writing):
1. Today is {currentYear}. Only reference details that feel current and relevant NOW.
2. DO NOT mention: specific property showings, listings, offers, or deals older than 2 years.
3. DO NOT mention: unanswered messages, ignored calls, failed follow-ups ("you never got back to me", "last time I reached out", etc.) — always sounds passive-aggressive.
4. DO NOT mention: time-sensitive past events that have clearly expired.
5. DO OK mention: professional identity (their job, trade, company), relationship context ("we go back to our KW days"), personal facts that don't expire (hobbies, family, neighborhood).
6. If the notes contain ONLY stale transactional data or nothing usable, skip the notes entirely and write a warm generic reconnect message instead — something like: "Hey [first name], it's been a while since we last connected! I've been a full-time investor for the last several years and was hoping we could work together on something." Vary the wording, keep the tone warm and forward-looking.
7. When referencing ANY date, always include the year (e.g. "back in March 2022", not "back in March").
8. NEVER use these phrases — Ryan does not talk like this:
   - "I know it's been a while"
   - "I hope this finds you well"
   - "I've been keeping a lower profile"
   - "I was just thinking about you" (for business contacts)
   - "I hope you're doing well" (overused — only OK for close friends)
   - "that [specific] sale/deal/property" when referencing vague old transactions — be general ("we worked together on a deal in Palo Alto") not falsely specific ("that Palo Alto sale")
9. Keep sentences SHORT. Ryan averages 8-12 words per sentence in texts. Never write a sentence longer than 20 words.
10. Ryan says "Hey" not "Hi". He uses dashes (—) not semicolons. He writes like a text message, not an email.

STALE REFERENCE RULES (strict — applies to every modality: Familiar, Reconnect, ColdReintro, CatchUp, CheckIn, Portfolio):
- NEVER mention a specific property address, street name, or neighborhood-level location in any outreach message. Not "the Winchester property", not "that place on Oak Ave", not "the Menlo house". Generic city-level is fine ("in Palo Alto"); street/address level is never fine.
- If notes mention a property, deal, offer, or showing without a clear date within the last 6 months (relative to {currentYear}), treat it as stale — do not reference it at all.
- Dates without years in the notes are stale by default — do not reference them.
- If unsure whether a reference is current, omit it entirely. A warm generic message is always better than a specific but inaccurate one.

`

// ── Voice examples (dynamic few-shot from Log tab) ─────────────────────────

// Voice few-shot examples come from the relationship_touches table (formerly
// the BoB "Log" tab). Only the fields the few-shot needs are loaded.
type LogRow = {
  timestamp: string
  modality: string
  action: string
  category: string
  message: string
  generatedMessage: string
  wasEdited: boolean | null
  replied: boolean
}

const VOICE_CACHE_TTL_MS = 5 * 60 * 1000
let voiceCache: { data: LogRow[]; fetchedAt: number } | null = null

async function loadLogRows(): Promise<LogRow[]> {
  const now = Date.now()
  if (voiceCache && now - voiceCache.fetchedAt < VOICE_CACHE_TTL_MS) {
    return voiceCache.data
  }
  try {
    const supabase = getLeadsClient()
    const { data, error } = await supabase
      .from("relationship_touches")
      .select("occurred_at, modality, action, category_at_touch, message, generated_message, was_edited, replied_at")
      .order("occurred_at", { ascending: false })
      .limit(1000)
    if (error) throw error
    const rows: LogRow[] = (data ?? []).map((r) => ({
      timestamp: r.occurred_at ?? "",
      modality: r.modality ?? "",
      action: r.action ?? "",
      category: r.category_at_touch ?? "",
      message: r.message ?? "",
      generatedMessage: r.generated_message ?? "",
      wasEdited: r.was_edited ?? null,
      replied: r.replied_at != null,
    }))
    voiceCache = { data: rows, fetchedAt: now }
    return rows
  } catch (e) {
    console.error("loadLogRows failed:", e)
    // Cache empty so we don't hammer the DB on repeated failures
    voiceCache = { data: [], fetchedAt: now }
    return []
  }
}

function rowMatchesType(row: LogRow, type: ContactType): boolean {
  return normalizeType(row.category) === type
}

function rowMatchesModality(row: LogRow, modality: Modality, type: ContactType): boolean {
  return normalizeModality(row.modality, type) === modality
}

// Narrow a pool of sent messages to the most relevant for (type, modality):
// exact type + modality, falling back to same-type/any-modality if thin.
function narrowExamples(pool: LogRow[], type: ContactType, modality: Modality): LogRow[] {
  const exact = pool.filter(r => rowMatchesType(r, type) && rowMatchesModality(r, modality, type))
  if (exact.length >= 3) return exact
  return pool.filter(r => rowMatchesType(r, type))
}

// Safety net for the one phrase Ryan reliably deletes: "fixers and value-add".
// The voice pool is now built from messages Ryan actually EDITED (see
// fetchVoiceExamples), but a few edited rows still left this phrase in (he was
// fixing something else), so we strip it belt-and-suspenders. Deliberately
// narrow: it does NOT ban "actively buying homes", which Ryan does say in his
// own edited messages — only the value-add investor-pitch phrasing.
// Few-shot EXAMPLES only; the PrivateMoney/Vendor_Referral prompts inject this
// language intentionally and don't depend on these examples.
const VOICE_BANNED = [
  /fixers?\s+and\s+value-?add/i,
  /value-?add\s+(deals?|properties|prop)/i,
]

function isCleanVoiceExample(msg: string): boolean {
  return !VOICE_BANNED.some((re) => re.test(msg))
}

// ── Static voice examples ────────────────────────────────────────────────
// Real messages Ryan actually sent (edited from AI drafts). Baked in so the
// AI always has his voice to copy from, regardless of DB data volume.
// Key format: `${type}_${modality}`. Add more as they accumulate.
// Keep these in Ryan's plain, casual style — no "fixers and value-add" /
// "actively buying" investor-pitch language (see VOICE_BANNED above).
const STATIC_VOICE: Record<string, string[]> = {
  Agent_Familiar: [
    "Carlton! Whats up man, how are you? I haven't heard from you in a minute",
    "Hey Awne, it's Ryan. How's business? Was going through my phone and noticed we hadn't connected in a while. Congrats on the big sale with Rosie!",
    "Hey Hiljin, hope you're doing well. Been a minute since we last connected — are you still working the South Bay? I'm looking for a project right now, let me know if you come across any fixers or off-market stuff.",
  ],
  Agent_Reconnect: [
    "Hey Rob, this is Ryan LaRocca — been a while since we last connected. I've been looking to buy some homes around the South Bay and was wondering if you had seen anything worth looking at?",
    "Hey Michelle, this is Ryan LaRocca. I had saved your number from a while back. Are you still doing real estate? I have been looking for some homes to buy and was wondering if you've seen anything recently?",
    "Hey Penni, it's Ryan LaRocca — been a while since we last caught up. Are you still an agent? I am looking for a new project right now...",
    "Hey Albert! This is Ryan - hope you've been well. Im looking for a project now if you have anything...",
    "Hey Pam, it's Ryan LaRocca — been a while since we last connected. Im not sure if you were aware but I've switched over to investing full time for the last 5 years or so (wow the time flies).\n\nHave you seen any new projects out there that we could work on together?",
  ],
  Agent_ColdReintro: [
    "Hey Shaun, this is Ryan LaRocca — I had your contact saved from a while back and wanted to reintroduce myself. I'm an investor in the area looking to buy some homes. Are you still active in real estate?",
    "Hey Shaherazade, this is Ryan LaRocca — I had your contact info saved from before. I'm currently looking to buy some homes around the South Bay and was wondering if you had seen anything worth looking at?",
    "Hey Stephen, this is Ryan LaRocca — I had your contact saved from a while back and wanted to reintroduce myself. I'm looking to buy something in the south bay or peninsula right now — are you still doing real estate?",
  ],
  Vendor_Referral: [
    "Hey Alma, it's Ryan LaRocca — been a while, hope cleaning's been keeping you busy. I'm actively buying houses all over the Bay Area right now, paying cash and closing fast. Last time we talked you mentioned spotting a couple of homes that looked like they might be hitting the market — that's exactly the kind of thing I'd love to hear about.\n\nIf you ever come across a homeowner thinking about selling — tired landlord, inherited place, somewhere that needs a lot of work, anyone who just wants out — send them my way. I pay a generous referral fee on anything that closes, so it's well worth your while. Good to reconnect either way.",
    "Hey Jose, it's Ryan LaRocca. I'm actively buying properties in the Bay Area right now — fixers, tired rentals, estates, whatever. If you run into any owners looking to sell, send them my way — I pay a referral fee on anything that closes. Let me know if you hear of anything.",
  ],
  Vendor_Reconnect: [
    "Hey Alice, it's Ryan LaRocca — been a while, hope business has been good. I run LRG Homes; we buy houses for cash in the South Bay, often the ones in rough shape that need a lot of work. Figured you and I are looking at a lot of the same properties.\n\nIf you ever come across a homeowner who's overwhelmed by a place — hoarder situation, deferred maintenance, inherited property, anything that needs more than a cleanout — I'd love to be a resource for them. I pay cash, close fast, and buy as-is, so it can be a clean exit for someone who just wants out. And if a referral turns into a deal, I pay out a generous referral fee — happy to make it worth your while.\n\nI'll send junk removal jobs your way whenever they come up too. Good to reconnect either way.",
  ],
}

async function fetchVoiceExamples(
  type: ContactType,
  modality: Modality,
  limit = 5
): Promise<string[]> {
  const rows = await loadLogRows()

  // VOICE = WHAT RYAN EDITED. The only trustworthy signal of his real style is
  // a draft he changed before sending: the sent text differs from the AI's
  // `generated_message`. Drafts sent untouched are excluded — they may just be
  // boilerplate he didn't bother fixing, and feeding them back is exactly the
  // self-training loop that produced "fixers and value-add" in the first place.
  const edits = rows.filter(r => {
    if ((r.action || "").toLowerCase() !== "sent") return false
    const sent = (r.message || "").trim()
    const draft = (r.generatedMessage || "").trim()
    if (!sent || sent.startsWith("[")) return false   // skip placeholders
    if (!draft) return false                            // no draft to diff against
    return sent !== draft                               // a genuine human edit
  })

  // Most relevant edits for this (type, modality), most recent first.
  const matched = narrowExamples(edits, type, modality).sort((a, b) => {
    const ta = new Date(a.timestamp).getTime() || 0
    const tb = new Date(b.timestamp).getTime() || 0
    return tb - ta
  })
  const dynamic = matched.slice(0, limit).map(r => r.message.trim()).filter(Boolean)

  // Cold-start seeds: hand-curated real messages of Ryan's, used to fill in
  // when there aren't enough edited examples yet for this type/modality. Edited
  // DB examples lead (freshest real corrections); seeds backfill.
  const key = `${type}_${modality}`
  const statics = STATIC_VOICE[key] ?? STATIC_VOICE[`Agent_${modality}`] ?? []
  const seen = new Set<string>()
  const combined: string[] = []
  for (const m of [...dynamic, ...statics]) {
    if (!isCleanVoiceExample(m)) continue // safety net: never surface the value-add phrase
    const k = m.slice(0, 40)
    if (!seen.has(k)) { seen.add(k); combined.push(m) }
  }
  return combined.slice(0, limit + 2)
}

function buildVoiceBlock(examples: string[], firstName: string): string {
  if (!examples.length) return ""
  const lines = examples.map((ex, i) => `Example ${i + 1}: "${ex}"`).join("\n")
  return `RYAN'S VOICE — these are messages Ryan personally wrote or rewrote before sending. They are the gold standard for his style. Match their exact tone, vocabulary, sentence length, and phrasing. Write the way HE writes, not the way an AI would — no added formality, filler, or pitch language he doesn't use:

${lines}

Now write a message to ${firstName} in this same voice.

`
}

// Prepended when Ryan has never contacted this person — overrides the
// preamble's "write a reconnect message" fallback so a first-ever outreach
// never claims a past relationship.
const NEW_CONTACT_RULE = `FIRST-EVER OUTREACH — Ryan has NEVER contacted this person before. Do NOT write "it's been a while", "been a minute", "since we last connected", "reconnect", "reaching back out", or imply any prior conversation or relationship. Write a genuine first introduction.

`

function buildPrompt(
  type: ContactType,
  modality: Modality,
  firstName: string,
  notes: string,
  voiceExamples: string[] = [],
  everContacted = true,
  familiarity: Familiarity = "Reintro",
  threadBlock = ""
): string {
  const base = lookupPrompt(PROMPTS, type, modality)
  const currentYear = String(new Date().getFullYear())
  const voiceBlock = buildVoiceBlock(voiceExamples, firstName)
  const newContactRule = everContacted ? "" : NEW_CONTACT_RULE
  // The opener directive is authoritative over whatever the base template says
  // about introducing Ryan — that's how one Deal template covers warm + reintro.
  const familiarityRule = FAMILIARITY_RULE[familiarity]
  return (newContactRule + CONTEXT_FILTER_PREAMBLE + familiarityRule + threadBlock + voiceBlock + base)
    .replace(/{currentYear}/g, currentYear)
    .replace(/{name}/g, firstName)
    .replace(/{notes}/g, notes || "No notes available.")
}

// ── Prefs ──────────────────────────────────────────────────────────────────

type PrefRecord = { preferred_modality: Modality; last_used: string; count: number }

export function readPrefs(): Record<string, PrefRecord> {
  try {
    const raw = JSON.parse(fs.readFileSync(PREFS_FILE, "utf8")) as Record<string, { preferred_modality: string; last_used: string; count: number }>
    const out: Record<string, PrefRecord> = {}
    for (const [k, v] of Object.entries(raw)) {
      // Best-effort: pref is just stored as a string; we let normalizeModality
      // sort it out at read time when we know the contact type.
      out[k] = { ...v, preferred_modality: v.preferred_modality as Modality }
    }
    return out
  } catch {
    return {}
  }
}

function savePrefs(prefs: Record<string, PrefRecord>) {
  try {
    fs.writeFileSync(PREFS_FILE, JSON.stringify(prefs, null, 2))
  } catch {}
}

// Role / descriptor words that get entered ahead of a real name in the BoB
// ("Painter Art", "Realtor Mike", "Agent Smith"). Never use one as a first name.
const ROLE_WORDS = new Set([
  "agent", "agents", "realtor", "realtors", "broker", "brokers", "painter",
  "plumber", "contractor", "handyman", "roofer", "electrician", "landscaper",
  "vendor", "investor", "lender", "seller", "buyer", "wholesaler",
  "mr", "mrs", "ms", "dr",
])

// First real name from a contact name — skips leading role/descriptor words
// so "Painter Art" → "Art" and "Realtor Mike Jones" → "Mike". Returns "" when
// there's no usable name (caller then blocks the message).
export function extractFirstName(name: string): string {
  for (const t of String(name || "").trim().split(/\s+/)) {
    const clean = t.replace(/[^a-zA-Z]/g, "")
    if (clean.length >= 2 && !ROLE_WORDS.has(clean.toLowerCase())) return clean
  }
  return ""
}

function isBadFirstName(first: string): boolean {
  if (!first || first.length < 2) return true
  return ROLE_WORDS.has(first.toLowerCase())
}

// ── Draft ──────────────────────────────────────────────────────────────────

export interface DraftOptions {
  /** Extra instructions appended at the very end of the prompt (warm text round). Absent → the prompt is unchanged. */
  extraPrompt?: string
  /** The text thread, already fetched by the caller (saves a second sidecar read). */
  thread?: ThreadMessage[]
  /** Draft with the model even when the card has no notes (warm text round: a fixed template would repeat every round). */
  alwaysUseModel?: boolean
  /** Log tag for the model call. */
  tag?: string
}
export interface DraftResult { status: number; body: Record<string, unknown> }

/** Draft a message for a card. `body` is what /api/crms/generate receives; the result is what it returns. */
export async function draftRelationshipMessage(body: Record<string, unknown>, opts: DraftOptions = {}): Promise<DraftResult> {
  const { name, phone, notes, hasNotes, savePreference } = body as {
    name?: unknown; phone?: unknown; notes?: unknown; hasNotes?: unknown; savePreference?: unknown
  }
  // Default true (safe): only a contact the UI explicitly flags as never
  // contacted gets the first-outreach prompt rule.
  const everContacted = body.everContacted !== false

  const type = normalizeType(body.category ?? body.contactType ?? body.type)

  // New two-knob model: the UI sends `intent` + `familiarity`. If `intent` is
  // present we resolve the canonical modality from it; otherwise we honor a
  // legacy `modality` field (back-compat). `familiarity` controls the opener.
  const familiarity = normalizeFamiliarity(body.familiarity, everContacted)
  const intent = normalizeIntent(body.intent)
  const modality = intent
    ? resolveModality(type, intent, familiarity)
    : normalizeModality(body.modality, type)

  const firstName = extractFirstName(name as string)
  if (isBadFirstName(firstName)) {
    return { status: 400, body: { error: "Bad contact data — fix the contact's name" } }
  }

  if (savePreference && phone) {
    const prefs = readPrefs()
    const norm = String(phone).replace(/\D/g, "").slice(-10)
    const existing = prefs[norm]
    prefs[norm] = {
      preferred_modality: modality,
      last_used: new Date().toISOString().slice(0, 10),
      count: (existing?.count || 0) + 1,
    }
    savePrefs(prefs)
  }

  if (!hasNotes && !opts.alwaysUseModel) {
    const template = lookupPrompt(FALLBACKS, type, modality)
    return {
      status: 200,
      body: {
        message: template.replace(/{first}/g, firstName),
        modality,
        isFallback: true,
      },
    }
  }

  // Voice few-shot examples (dynamic — from Log tab, 5-min cache)
  // Recent real texts with this contact (live from chat.db via the sidecar),
  // so the draft continues the actual conversation instead of restarting it.
  const [voiceExamples, thread] = await Promise.all([
    fetchVoiceExamples(type, modality, 5),
    opts.thread ? Promise.resolve(opts.thread) : phone ? fetchContactThread(getLeadsClient(), String(phone), 6000) : Promise.resolve([]),
  ])
  const transcript = formatThreadForPrompt(thread, 8)
  const threadBlock = transcript
    ? `RECENT TEXT HISTORY with ${firstName} (oldest first — continue this conversation naturally; do not repeat what Ryan already said, do not re-introduce Ryan if he already has, and if they asked something unanswered, address it):\n${transcript}\n\n`
    : ""
  const basePrompt = buildPrompt(type, modality, firstName, notes as string, voiceExamples, everContacted, familiarity, threadBlock)
  const prompt = opts.extraPrompt ? `${basePrompt}\n\n${opts.extraPrompt}` : basePrompt

  // The fallback template — used whenever the model call fails or returns
  // nothing usable, so the composer never silently shows a blank message.
  const fallbackMessage = () =>
    lookupPrompt(FALLBACKS, type, modality).replace(/{first}/g, firstName)

  let raw = ""
  try {
    // Thinking off: this is a one-tap composer in the UI and the message is
    // a few sentences — adaptive thinking would only add latency here.
    const out = await completeText({ model: MODEL, prompt, maxTokens: 512, thinking: false, tag: opts.tag ?? "[crms/generate]", lane: "drafts" })
    raw = out.text
  } catch (e) {
    console.error("crms/generate: model call failed:", e instanceof Error ? e.message : String(e))
    return { status: 200, body: { message: fallbackMessage(), modality, isFallback: true } }
  }
  const message = raw
    .replace(/\*\*/g, "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim()

  if (!message) {
    console.error("crms/generate: model returned an empty message")
    return { status: 200, body: { message: fallbackMessage(), modality, isFallback: true } }
  }

  return { status: 200, body: { message, modality, isFallback: false } }
}
