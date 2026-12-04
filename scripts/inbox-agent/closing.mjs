// Inbox Agent — closing packages from escrow (Ryan 2026-12-03).
//
// Escrow (Chicago Title via inHere) sends the documents a party signed at
// signing as one scanned PDF — "S Signed Copies.pdf" = Seller ("B" = Buyer):
// the ESTIMATED SELLER'S STATEMENT up front ("Page 1 of 2"), then the Closing
// Disclosure, disbursement, sale escrow instructions, owner's affidavit, grant
// deed, 1099-S, payoff demand approval, prelim approval, wire-fraud notice.
// pdftotext reads nothing from it (scans).
//
// Ryan's spec (agreed 2026-12-03):
//   * A signed-documents package from escrow is a CLOSING package: the whole
//     PDF goes to Properties/<street>/Closing as
//     "Closing - Seller signed documents 2026-12-03.pdf" (date = email date, PT).
//   * The settlement statement pages are split out into their own PDF, filed
//     in Closing as the statement ("<street> Seller Statement <date>
//     estimated|FINAL.pdf", the same name the closing_statement rule uses) so
//     the statement handling runs on it: the diff against the previous
//     statement, and the market-cycle registry event when it is final.
//   * The Telegram line names the property, what was filed, and the net to
//     seller (or the buyer's cash to close) read from the statement.
//
// Pure helpers first (unit-tested), then the one model call.
import { ptDate, sanitizeFilename } from "./env.mjs"
import { CLOSING_SUBFOLDER } from "./filing.mjs"
import { SONNET, completeJson } from "./llm.mjs"
import { extractPages, pdfPageCount } from "./pdf.mjs"

/** Pages handed to the model to find the statement (it sits at the front). */
export const STATEMENT_SCAN_PAGES = 6

const SIGNED_PACKAGE_RE = /\bsigned\s+(?:copies|docs|documents|package)\b|\bsigning\s+package\b|\bclosing\s+package\b/i

/**
 * Is this file escrow's signed-documents package, and whose? "seller" | "buyer" | null.
 * "S Signed Copies.pdf" → seller, "B Signed Copies.pdf" → buyer, "Seller Signed Docs.pdf" → seller.
 * A package whose name has no side letter takes the side from the subject, else "unknown".
 * @param {string} filename
 * @param {string} [subject]
 * @returns {"seller"|"buyer"|"unknown"|null}
 */
export function closingPackageSide(filename, subject = "") {
  const f = String(filename || "").replace(/\.[a-z0-9]{2,5}$/i, "").trim()
  if (!SIGNED_PACKAGE_RE.test(f)) return null
  if (/^(?:s|seller'?s?)\b/i.test(f) || /\bseller'?s?\b/i.test(f)) return "seller"
  if (/^(?:b|buyer'?s?)\b/i.test(f) || /\bbuyer'?s?\b/i.test(f)) return "buyer"
  if (/\bseller\b/i.test(subject)) return "seller"
  if (/\bbuyer\b/i.test(subject)) return "buyer"
  return "unknown"
}

/**
 * Where a closing package and its statement go, and what they are called.
 * @param {{ property: string, side: "seller"|"buyer"|"unknown", receivedAt: string, stage?: "estimated"|"final"|null, ext?: string }} a
 */
export function closingNames({ property, side, receivedAt, stage = null, ext = "pdf" }) {
  const d = ptDate(receivedAt)
  const who = side === "buyer" ? "Buyer" : side === "seller" ? "Seller" : null
  return {
    folder: `Properties/${property}/${CLOSING_SUBFOLDER}`,
    packageName: sanitizeFilename(`Closing - ${who ? `${who} signed` : "Signed"} documents ${d}.${ext}`),
    statementName: sanitizeFilename(`${property} ${who || "Seller"} Statement ${d}${stage === "final" ? " FINAL" : " estimated"}.${ext}`),
  }
}

/**
 * The statement's pages from the model's read, checked: 1-based, contiguous
 * from first_page for page_count pages, inside the document. [] when the read
 * found no statement or is not usable.
 * @param {{ found?: boolean, first_page?: number, page_count?: number } | null} read
 * @param {number|null} totalPages
 */
export function statementPages(read, totalPages) {
  if (!read || read.found === false) return []
  const first = Number(read.first_page)
  const count = Number(read.page_count)
  if (!Number.isInteger(first) || first < 1) return []
  const n = Number.isInteger(count) && count >= 1 && count <= 8 ? count : 1
  const out = []
  for (let p = first; p < first + n; p++) if (!totalPages || p <= totalPages) out.push(p)
  return out
}

/** "$1,234,567.89" | 1234567.89 → 1234567.89; null when not a number. */
export function amountOf(v) {
  if (v === null || v === undefined || v === "") return null
  const n = typeof v === "number" ? v : Number(String(v).replace(/[$,\s]/g, "").replace(/^\((.*)\)$/, "-$1"))
  return Number.isFinite(n) ? n : null
}
export function usd(n) {
  const v = amountOf(n)
  return v === null ? null : `$${v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
}

/** The money line for the Telegram card: "Net to seller: $X (estimated)" / "Buyer's cash to close: $Y (final)". */
export function moneyLine(read, side) {
  const stage = read?.stage === "final" ? "final" : "estimated"
  if (side === "buyer") {
    const c = usd(read?.cash_to_close)
    return c ? `Buyer's cash to close: ${c} (${stage})` : null
  }
  const net = usd(read?.net_to_seller)
  return net ? `Net to seller: ${net} (${stage})` : null
}

export const STATEMENT_SYSTEM = `You read the first pages of a scanned escrow closing package (a PDF of documents one party signed) and find the settlement statement in it. Be literal: copy numbers exactly as printed. Output strict JSON only.`
export function statementPrompt({ filename, pagesSent, totalPages }) {
  return `DOCUMENT: ${filename} — these are pages 1-${pagesSent} of ${totalPages || "?"}.

Find the settlement statement: titled like "ESTIMATED SELLER'S STATEMENT", "SELLER'S FINAL SETTLEMENT STATEMENT", "BUYER'S ESTIMATED SETTLEMENT STATEMENT", "FINAL BUYER'S STATEMENT", "Closing Statement". It usually starts on page 1 and prints "Page 1 of 2" at the bottom. NOT the statement: the Closing Disclosure (CFPB form), disbursement authorizations, escrow instructions, affidavits, deeds, 1099-S, payoff demands.

Return JSON only:
{"found": true|false, "title": "ESTIMATED SELLER'S STATEMENT"|null, "first_page": 1, "page_count": 2, "stage": "estimated"|"final", "side": "seller"|"buyer", "address": "5764 Halleck Drive, San Jose, CA 95123"|null, "label": "5764 Halleck Dr"|null, "escrow_number": "FWPS3021265111"|null, "closing_date": "YYYY-MM-DD"|null, "sale_price": 1234567.00|null, "net_to_seller": 123456.78|null, "cash_to_close": null}

"first_page" = the PDF page (1-based, of the pages you see) where the statement starts. "page_count" = how many pages the statement has (from its "Page X of N" footer; count what you see when there is none). "stage" = "final" only when the title says final (else "estimated"). "net_to_seller" = the seller's bottom line — "NET PROCEEDS", "Cash to Seller", "Balance due Seller" (seller statements only). "cash_to_close" = the buyer's "Balance due from Buyer" / "Cash to close" (buyer statements only). "label" = number + street name only (e.g. "5764 Halleck Dr"). "closing_date" = the closing / settlement / disbursement date printed on the statement. Plain numbers, no "$" or commas.`
}

/**
 * Find the statement in a closing package: the first pages go to the model,
 * the statement's pages are cut out of the whole PDF.
 * @returns {Promise<{ read: object|null, pages: number[], bytes: Buffer|null, totalPages: number|null }>}
 */
export async function readStatement(packageBytes, filename) {
  const totalPages = await pdfPageCount(packageBytes)
  const sent = Math.min(STATEMENT_SCAN_PAGES, totalPages || STATEMENT_SCAN_PAGES)
  const head = totalPages && totalPages > sent ? await extractPages(packageBytes, Array.from({ length: sent }, (_, i) => i + 1)) : packageBytes
  const read = await completeJson({
    model: SONNET, thinking: false, maxTokens: 600, tag: "[closing-stmt]",
    system: STATEMENT_SYSTEM,
    prompt: statementPrompt({ filename, pagesSent: sent, totalPages }),
    docs: [{ kind: "pdf", data: head, mime: "application/pdf", name: filename }],
  })
  const pages = statementPages(read, totalPages)
  const bytes = pages.length ? await extractPages(packageBytes, pages) : null
  return { read, pages, bytes, totalPages }
}
