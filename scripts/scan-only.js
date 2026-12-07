// Letter-scan cards never get an automatic text or email (owner, 2026-12-06).
//
// A card made from a scanned letter (lib/scanCard.ts, lead_type 'scan') can
// carry a phone the person typed on the letter page's check-back form. They
// gave no texting consent and the owner never agreed to any automatic text to
// them, so every sender that picks people by itself (drip engine, autopilot,
// the judge's sweep) skips a person whose ONLY rows are scan rows. Once they
// call, text or send the offer form themselves, a non-scan row joins the card
// and they are a normal lead again.
//
// Plain CommonJS: the Mac mini runs these scripts with node, no TS toolchain.
// MIRROR of lib/scanCard.ts isScanOnlyCard — keep in sync.

const SCAN_LEAD_TYPE = "scan"

function isScanRow(r) {
  return !!r && r.lead_type === SCAN_LEAD_TYPE
}

function isScanOnlyCluster(rows) {
  return Array.isArray(rows) && rows.length > 0 && rows.every(isScanRow)
}

/**
 * Drop the people whose card is scan rows only. A non-scan row in the list is
 * a person who reached out (it can't be scan-only) and costs no query; a scan
 * row is checked against every row sharing its phone / email. A failed read
 * drops the row: never send on a guess.
 */
async function dropScanOnly(sb, leads, tag = "[scan-only]") {
  const out = []
  for (const lead of leads || []) {
    if (!isScanRow(lead)) { out.push(lead); continue }
    const ors = []
    if (lead.caller_phone && !/anonymous/i.test(lead.caller_phone)) ors.push(`caller_phone.eq.${lead.caller_phone}`)
    if (lead.email) ors.push(`email.eq.${String(lead.email).toLowerCase()}`)
    if (!ors.length) { console.log(`${tag} ${lead.id}: letter-scan card, no contact — skipped`); continue }
    const { data, error } = await sb.from("leads").select("id, lead_type").or(ors.join(",")).limit(500)
    if (error) { console.warn(`${tag} ${lead.id}: cluster read failed (${error.message}) — skipped`); continue }
    if (isScanOnlyCluster(data || [])) { console.log(`${tag} ${lead.id}: letter-scan card only (they haven't reached out) — skipped`); continue }
    out.push(lead)
  }
  return out
}

module.exports = { SCAN_LEAD_TYPE, isScanRow, isScanOnlyCluster, dropScanOnly }
