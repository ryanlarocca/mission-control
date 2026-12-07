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
//                voicemail, a first-time number gets Jackie)
//   not office   removed from OFFICE_NUMBERS — no Relationships detour, a
//                text/call is a lead row like on MFM-A / MFM-B
//
// Pure, no I/O, imported by lib/leads.ts (so it must not import it back).

import warmLineConfig from "@/config/warm-line.json"

export interface WarmLineConfig {
  number: string
  label: string
  campaign_name: string
  active: boolean
}

export const WARM_LINE: WarmLineConfig = {
  number: String((warmLineConfig as Partial<WarmLineConfig>).number ?? ""),
  label: String((warmLineConfig as Partial<WarmLineConfig>).label ?? ""),
  campaign_name: String((warmLineConfig as Partial<WarmLineConfig>).campaign_name ?? ""),
  active: (warmLineConfig as Partial<WarmLineConfig>).active === true,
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
