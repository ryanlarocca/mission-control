// The warm letter line — Warm January 2027 (owner, 2026-12-06).
//
// ~126+ personal letters go to past leads (everyone who ever answered one of
// his mailers). They print ONE number, +14084930632, which today is the
// "Office — Info" line: an office line (lib/office-inbound — Relationships
// first, unknown callers become Relationships contacts, no drip stamp, no
// Jackie). config/warm-line.json `active` switches it, at deploy time, to a
// mailer line:
//
//   label        CAMPAIGN_MAP → "WARM-JAN-2027" (the campaign row "Warm
//                January 2027" declares it as source_label, so
//                resolveCampaignId credits every row to it)
//   override     SOURCE_OVERRIDE_NUMBERS — a returning caller's new row takes
//                the warm label (their earlier rows keep theirs), status back
//                to New unless do-not-contact (resolveIntakeStatus §6). The
//                person lands on their EXISTING card: cards group by phone.
//   Jackie       JACKIE_LINES — the same rules as every mailer line
//                (lib/jackie decideArm: a known caller still goes to Ryan's
//                voicemail, a first-time number gets Jackie). `known_caller`
//                picks what a KNOWN caller gets when Ryan doesn't pick up:
//                "mailer_rule" (default) = Ryan's voicemail, as on every
//                mailer line; "jackie" = Jackie answers, with their name and
//                building from the card. Relationships contacts and people
//                off the list still go to voicemail either way.
//   not office   removed from OFFICE_NUMBERS — no Relationships detour, a
//                text/call is a lead row like on MFM-A / MFM-B
//
// Pure, no I/O, imported by lib/leads.ts (so it must not import it back).

import warmLineConfig from "@/config/warm-line.json"

export type WarmKnownCaller = "mailer_rule" | "jackie"

export interface WarmLineConfig {
  number: string
  label: string
  campaign_name: string
  active: boolean
  /** A known caller Ryan doesn't answer: Ryan's voicemail ("mailer_rule", default) or Jackie. */
  known_caller?: WarmKnownCaller
}

export const WARM_LINE: WarmLineConfig = {
  number: String((warmLineConfig as Partial<WarmLineConfig>).number ?? ""),
  label: String((warmLineConfig as Partial<WarmLineConfig>).label ?? ""),
  campaign_name: String((warmLineConfig as Partial<WarmLineConfig>).campaign_name ?? ""),
  active: (warmLineConfig as Partial<WarmLineConfig>).active === true,
  known_caller: (warmLineConfig as Partial<WarmLineConfig>).known_caller === "jackie" ? "jackie" : "mailer_rule",
}

/**
 * Does a KNOWN caller on this line go to Jackie instead of Ryan's voicemail?
 * Only on the warm line, only while it is active, only with known_caller
 * "jackie". Anything else (other lines, a typo in the config) → false: the
 * mailer-line rule.
 */
export function warmKnownCallerToJackie(line: string, cfg: WarmLineConfig = WARM_LINE): boolean {
  return cfg.active && cfg.known_caller === "jackie" && /^\+1\d{10}$/.test(cfg.number) && line === cfg.number
}

export interface LineSets {
  campaignMap: Record<string, string>
  officeNumbers: string[]
  jackieLines: string[]
  overrideNumbers: string[]
}

/**
 * The line tables with the warm line applied. Inactive (or a config missing
 * its number / label) → the tables unchanged, byte for byte.
 */
export function applyWarmLine(cfg: WarmLineConfig, base: LineSets): LineSets {
  if (!cfg.active || !/^\+1\d{10}$/.test(cfg.number) || !cfg.label) {
    return { campaignMap: { ...base.campaignMap }, officeNumbers: [...base.officeNumbers], jackieLines: [...base.jackieLines], overrideNumbers: [...base.overrideNumbers] }
  }
  const add = (list: string[]) => (list.includes(cfg.number) ? [...list] : [...list, cfg.number])
  return {
    campaignMap: { ...base.campaignMap, [cfg.number]: cfg.label },
    officeNumbers: base.officeNumbers.filter(n => n !== cfg.number),
    jackieLines: add(base.jackieLines),
    overrideNumbers: add(base.overrideNumbers),
  }
}

/**
 * "Responded to the warm letter": a row that came in on the warm line (its
 * source carries the warm label once the line is active). The card shows the
 * label as its campaign; this is the test for code that needs a yes / no.
 */
export function isWarmLetterResponse(row: { source?: string | null; twilio_number?: string | null }, cfg: WarmLineConfig = WARM_LINE): boolean {
  if (!cfg.label) return false
  return row.source === cfg.label
}

/** Does any row of a card (cluster) carry the warm-letter response? */
export function cardRespondedToWarmLetter(rows: readonly { source?: string | null }[], cfg: WarmLineConfig = WARM_LINE): boolean {
  return rows.some(r => isWarmLetterResponse(r, cfg))
}
