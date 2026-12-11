/**
 * Agent email-drip campaign — the 11-touch sequence (content locked with
 * Ryan 2026-07-17; copy de-AI-ified 2026-07-20 per Ryan's test-send
 * feedback: NO em dashes, NO middle dots, human subject lines. Keep it
 * that way — plain hyphens, commas, and periods only.)
 *
 * Deterministic merge templates for v1 — no per-contact AI on drafts, so
 * what Ryan approves in the queue is exactly what sends. Merge fields:
 *   {{first_name}}  → contact first name, falls back to "there"
 *
 * Touch 10 is a deliberate placeholder: market commentary written fresh at
 * send time (stale canned commentary is the newsletter smell we're
 * avoiding). The engine refuses to draft it until the copy is filled in.
 *
 * dayOffset = days after the PREVIOUS touch (touch 1 fires at import).
 * 2026-08-24 (Ryan): every touch is 30 days after the previous one — "T2 one
 * month out from T1, then monthly." The July 14/21/35/40/45 ladder is gone.
 */

export const AGENTS_LINE_DISPLAY = "(650) 910-4007"

// Signature: no postal address by Ryan's explicit call (2026-07-18) — the
// list is professional colleagues he knows, and he accepts the CAN-SPAM
// exposure. The working opt-out line stays.
export function makeSignature() {
  return `Ryan LaRocca, LRG Homes\nCall or text: ${AGENTS_LINE_DISPLAY}\nReply "remove" anytime to opt out.`
}

export const TOUCHES = [
  {
    touch: 1,
    dayOffset: 0,
    label: "South Bay reintro + buy box",
    subject: "Buying in the South Bay again",
    body: `Hi {{first_name}}, Ryan LaRocca with LRG Homes. I'm an investor buying directly from agents and wanted to get on your radar. I'm actively buying single-family homes and 2-15 unit multifamily. South Bay is home turf (San Jose, Sunnyvale, Santa Clara) but I'll go anywhere in the Bay under $4M. As-is, quick close, no drama.

If you've got a listing that fits, especially one that's rough, stuck, or getting no love, I'd genuinely like a look. Just reply here or text me at ${AGENTS_LINE_DISPLAY}.`,
  },
  {
    touch: 2,
    dayOffset: 30,
    label: "Why agents send me deals",
    subject: "The buyer who actually closes",
    body: `Hi {{first_name}}, quick follow-up on my note from a while back. When I say I make it easy, here's what I mean: no financing contingencies to sweat, proof of funds ready whenever you need it, and if it's your listing you're welcome to both sides. I close what I put under contract. That's the whole reputation I'm trying to keep.

One relationship, multiple closings. Keep me in mind next time something fits.`,
  },
  {
    touch: 3,
    dayOffset: 30,
    label: "Proof of real (Kirkland / Ridgeview / Limewood)",
    subject: "A few recent purchases",
    body: `Hi {{first_name}}, in case it helps to know I'm not just talk, here are a few recent purchases: 674 Kirkland Ave in Sunnyvale (6 units), 93 Ridgeview Ave and 1958 Limewood Dr in San Jose. Different stories, same pattern: bought as-is, closed quick, everyone moved on with their lives.

Not chasing volume, just the right ones. If something similar crosses your desk, I'm a text away.`,
  },
  {
    touch: 4,
    dayOffset: 30,
    label: "Send me your headaches",
    subject: "Your toughest listing",
    body: `Hi {{first_name}}, every agent has one: the hoarder house, the tenants who won't allow showings, the unpermitted addition, the one that's been sitting for 90 days. Those are honestly my favorite deals. Condition and complications don't scare me off, they're usually why the numbers work.

Before you spend another weekend holding it open, send it my way.`,
  },
  {
    touch: 5,
    dayOffset: 30,
    label: "Fell out of escrow",
    subject: "If your buyer ever walks",
    body: `Hi {{first_name}}, filing this away for when you need it: if a deal falls out of escrow, text me before you put it back on. I'll give you a real number within 24 hours, and your seller skips the back-on-market stigma entirely.

Hope you never need this email. But you probably will.`,
  },
  {
    touch: 6,
    dayOffset: 30,
    label: "Buy-box refresher, SFH-forward",
    subject: "Not just apartments",
    body: `Hi {{first_name}}, quick reminder since most of your business is residential: I buy single-family too, not just units. Estates, tenant-occupied, dated, fire-damaged, all fine. Anywhere in the Bay under $4M.

Same deal as always: as-is, fast, easy. What are you working on these days? If anything fits, send it my way.`,
  },
  {
    touch: 7,
    dayOffset: 30,
    label: "Mid-year human check-in (no pitch)",
    subject: "Checking in",
    body: `Hi {{first_name}}, no pitch this time, just checking in. How's your year treating you?

If anything's sitting on your desk you're not sure what to do with, happy to be a second set of eyes on it, even if I'm not the buyer.`,
  },
  {
    touch: 8,
    dayOffset: 30,
    label: "Off-market / pre-MLS",
    subject: "Before it hits the MLS",
    body: `Hi {{first_name}}, got a coming-soon, a seller who dreads showings, or a pocket listing? I'll make an offer before it ever hits the market. You keep your full commission and skip the photos, staging, and open-house grind.

Worth a text before the sign goes up.`,
  },
  {
    touch: 9,
    dayOffset: 30,
    label: "Probate / trust / estate",
    subject: "The complicated ones",
    body: `Hi {{first_name}}, probate, trusts, estates, divorce sales: the deals with messy paperwork and messier timelines. I've closed them, I'm patient with courts, and thirty years of deferred maintenance is fine by me.

If you've got one of these in your pipeline, text me the details. I'll make it the easiest call you make on it.`,
  },
  {
    touch: 10,
    dayOffset: 30,
    label: "Market observation (WRITE FRESH AT SEND TIME)",
    subject: null, // placeholder — engine refuses to draft until filled in
    body: null,
  },
  {
    touch: 11,
    dayOffset: 30,
    label: "Year-end thanks (pitch-free)",
    subject: "Thank you",
    body: `{{first_name}}, as the year wraps up, I just wanted to say thanks for staying connected. This business runs on relationships and I don't take them for granted.

Have a great holiday season. I'll be buying again in the new year. Talk soon.`,
  },
]

// Investors on ladder D (Ryan 2026-12-10: same cold emails as the agents,
// with the agent-only lines swapped). Fixed copy, never the per-person
// composer (its prompt is written to agents) and never the DB overrides.
export const INVESTOR_TOUCHES = [
  {
    touch: 1,
    label: "Cold email #1 (investor)",
    subject: "Buying in the South Bay again",
    body: `Hi {{first_name}}, Ryan LaRocca with LRG Homes. I'm buying in the South Bay again and wanted to get on your radar. I'm actively buying single-family homes and 2-15 unit multifamily. South Bay is home turf (San Jose, Sunnyvale, Santa Clara) but I'll go anywhere in the Bay under $4M. As-is, quick close, no drama.

If you come across something that isn't a fit for you, a deal you're passing on or one you'd wholesale, I'd genuinely like a look. Just reply here or text me at ${AGENTS_LINE_DISPLAY}.`,
  },
  {
    touch: 2,
    label: "Cold email #2 (investor)",
    subject: "the buyer who actually closes",
    body: `Hi {{first_name}}, quick follow-up on my note from a while back. When I say I make it easy, here's what I mean: no financing contingencies to sweat, proof of funds ready whenever you need it, and a close date that works for you. I close what I put under contract. That's the whole reputation I'm trying to keep.

One relationship, multiple closings. Keep me in mind next time something doesn't fit your box.`,
  },
]

// Live copy is in the campaign_templates DB table (editable from Telegram
// via the copy: command, 2026-08-06); pass its rows as `overrides` (Map of
// touch_number → {subject, body, label}). The TOUCHES above are the seed
// and the fallback when no DB row exists.
export function renderTouch(touchNumber, contact, overrides, { investor = false } = {}) {
  if (investor) {
    const t = INVESTOR_TOUCHES.find((x) => x.touch === touchNumber)
    if (!t) return null // investors get emails #1 and #2 only
    const first = (contact.first_name || contact.name || "").trim().split(/\s+/)[0] || "there"
    const fill = (s) => s.replaceAll("{{first_name}}", first)
    return { placeholder: false, label: t.label, subject: fill(t.subject), body: `${fill(t.body)}\n\n${makeSignature()}` }
  }
  const file = TOUCHES.find((x) => x.touch === touchNumber)
  const db = overrides?.get?.(touchNumber)
  const t = db ? { label: db.label ?? file?.label, subject: db.subject, body: db.body } : file
  if (!t) return null
  if (!t.subject || !t.body) return { placeholder: true, label: t.label }
  const first = (contact.first_name || contact.name || "").trim().split(/\s+/)[0] || "there"
  const fill = (s) => s.replaceAll("{{first_name}}", first)
  return {
    placeholder: false,
    label: t.label,
    subject: fill(t.subject),
    body: `${fill(t.body)}\n\n${makeSignature()}`,
  }
}

export function nextOffsetDays(touchJustSent) {
  const next = TOUCHES.find((x) => x.touch === touchJustSent + 1)
  return next ? next.dayOffset : null // null → sequence complete
}
