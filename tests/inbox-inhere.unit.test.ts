// Inbox agent — inHere (Chicago Title / FNF title portal) fetcher + closing packages (2026-12-03).
// Pure pieces only: the notification email shape (link only in the HTML part),
// the click allowlist, block / failed-login text, which portal documents to
// take, the same-link requeue rule, and the closing-package names / statement
// pages / money line. The browser flow itself is proven live, not here.
import { describe, expect, it } from "vitest"
import { detectProvider, documentLinks, hrefsIn, inhereDocKey, inhereMessagesUrl, inhereNotice, inhereTransactionId, providerKind, providerLabel, queuesOnSystemEmail } from "../scripts/inbox-agent/fetch/providers.mjs"
import { blockedText, etimeSeconds, inhereClickAllowed, loginFailedText, pickDocuments } from "../scripts/inbox-agent/fetch/inhere.mjs"
import { requeueDecision } from "../scripts/inbox-agent/fetch/index.mjs"
import { amountOf, closingNames, closingPackageSide, moneyLine, statementPages } from "../scripts/inbox-agent/closing.mjs"
import { CLOSING_SUBFOLDER, PROPERTY_SUBFOLDERS } from "../scripts/inbox-agent/filing.mjs"

const LINK = "https://go.inhere.com/messagelogin/transactions/44867053/Messages"
// The Halleck email (gmail 1a23d1f31a2d3d7a), modelled: Gmail's text part is the HTML stripped — no URLs in it.
const halleck = {
  id: "1a23d1f31a2d3d7a",
  subject: "Copies of Signed Docs - 5764 Halleck Dr - FWPS3021265111",
  from: { email: "escrow.assistant@title.example", name: "Escrow Assistant" },
  text: `This message was sent securely using     Zix  &#174;\n\n inHere Notification Email  -->\n\n\t\t\t\t\t\t\t\t We have a notification\n\n\t\t\t\t\t\t\t\twaiting just for you inHere&reg;.\n\n\t\t\t\t\t\t\t\tHi!\n\n\n\n\t\t\t\t\t\t\t\t\tYou have a new notification for your transaction waiting inHere&reg;.\n\n\t\t\t\t\t\t\t\tOur Order Number:\n\n\t\t\t\t\t\t\t\tFWPS3021265111\n\n\n\t\t\t\t\t\t\t\tAddress:\n\n\t\t\t\t\t\t\t\t5764 Halleck Drive, San Jose CA 95123\n\n\n\t\t\t\t\t\t\t\tStatus:\n\n\t\t\t\t\t\t\t\tOpen Order\n\n\n\t\t\t\t\t\t\t\tSummary of Changes:\n\n Message & Documents Shared\n\nList of Documents:\n\n S Signed Copies.pdf\n\n\n\t\t\t\t\t\t\t\t  \n\n\n\t\t\t\t\t\t\t\t\tOur inHere&reg; app and portal have all the order details you need. To view your notification, click the button below.\n\n View My Notification \n\n Looking forward to working with you,\n\n Escrow Assistant`,
  html: `<a href="http://www.zixcorp.com/get-started/">Zix</a> … <a href="${LINK}" target="_blank">View My Notification</a> <a href="https://inhere.com/secure">Secure My Email</a> <a href="https://inhere.com">inHere</a> <a href="https://apps.apple.com/us/app/fnf-inhere/id1510624411">App Store</a> <a href="https://play.google.com/store/apps/details?id=com.fnf.inhere">Google Play</a> <a href="https://fnf.com/FNF/media/media/PDF/Privacy.pdf">Privacy</a>`,
  attachments: [],
}

describe("detectProvider — inHere", () => {
  it("recognises a transaction link and nothing else on inhere.com / fnf.com", () => {
    expect(detectProvider(LINK)).toBe("inhere")
    expect(detectProvider("https://go.inhere.com/Transactions/44897237/Messages")).toBe("inhere")
    expect(detectProvider("https://go.inhere.com/transactions/44897237/Documents")).toBe("inhere")
    expect(detectProvider("https://go.inhere.com/messagelogin/transactions/44897237")).toBe("inhere")
    expect(detectProvider("https://go.inhere.com/MessageLogin")).toBeNull()
    expect(detectProvider("https://go.inhere.com/Dashboard")).toBeNull()
    expect(detectProvider("https://inhere.com/secure")).toBeNull()
    expect(detectProvider("https://inhere.com")).toBeNull()
    expect(detectProvider("https://fnf.com/FNF/media/media/PDF/inHere_Terms.pdf")).toBeNull()
    expect(detectProvider("https://evil.example.com/?u=https://go.inhere.com/messagelogin/transactions/1234/Messages")).toBeNull()
    expect(inhereTransactionId(LINK)).toBe("44867053")
    expect(inhereTransactionId("https://inhere.com")).toBeNull()
    expect(inhereMessagesUrl("44867053")).toBe("https://go.inhere.com/Transactions/44867053/Messages")
  })
  it("is a document provider that queues on a system email, labelled for cards", () => {
    expect(providerKind("inhere")).toBe("document")
    expect(queuesOnSystemEmail("inhere")).toBe(true)
    expect(providerLabel("inhere")).toBe("inHere (title portal)")
  })
})

describe("documentLinks — the inHere link lives only in the HTML part", () => {
  it("finds exactly the transaction link on the Halleck email", () => {
    expect(documentLinks(halleck)).toEqual([{ url: LINK, provider: "inhere" }])
    expect(hrefsIn(`<a href="https://a.com/x?y=1&amp;z=2">x</a>`)).toEqual(["https://a.com/x?y=1&z=2"])
  })
  it("reads HTML hrefs for inHere only — a DocuSign link that is only in the HTML stays unseen (unchanged behaviour)", () => {
    const ds = { text: "Please review", html: `<a href="https://na4.docusign.net/Signing/EmailStart.aspx?a=1&amp;r=2">Review</a>` }
    expect(documentLinks(ds)).toEqual([])
  })
})

describe("inhereNotice — the notification, read", () => {
  it("order, address, listed documents, transaction", () => {
    expect(inhereNotice(halleck)).toEqual({ url: LINK, transactionId: "44867053", order: "FWPS3021265111", address: "5764 Halleck Drive, San Jose CA 95123", documents: ["S Signed Copies.pdf"] })
  })
  it("several documents; a notice with none listed; not a notice at all", () => {
    const two = { ...halleck, text: halleck.text.replace(" S Signed Copies.pdf", " Seller Net Sheet.pdf\n Wire Instructions.pdf") }
    expect(inhereNotice(two)?.documents).toEqual(["Seller Net Sheet.pdf", "Wire Instructions.pdf"])
    const milestone = { ...halleck, text: halleck.text.replace(/Summary of Changes:[\s\S]*?S Signed Copies\.pdf/, "Summary of Changes:\n\n Milestone completed: Earnest Money Received") }
    expect(inhereNotice(milestone)?.documents).toEqual([])
    expect(inhereNotice({ ...halleck, text: "Hi Ryan, see you at closing." })).toBeNull()
    expect(inhereNotice({ ...halleck, html: "<a href='https://inhere.com'>x</a>" })).toBeNull()
  })
})

describe("portal documents + click allowlist", () => {
  it("matches the portal's labels to the email's list, size suffix ignored", () => {
    expect(inhereDocKey("S Signed Copies.pdf (1.66 MB)")).toBe("s signed copies.pdf")
    expect(pickDocuments(["S Signed Copies.pdf (1.66 MB)", "Older Net Sheet.pdf (80 KB)"], ["S Signed Copies.pdf"])).toEqual({ take: ["S Signed Copies.pdf (1.66 MB)"], missing: [] })
    expect(pickDocuments(["Older Net Sheet.pdf (80 KB)"], ["S Signed Copies.pdf"])).toEqual({ take: [], missing: ["S Signed Copies.pdf"] })
    expect(pickDocuments(["A.pdf (1 KB)", "B.pdf (2 KB)", "A.pdf (1 KB)"], [])).toEqual({ take: ["A.pdf (1 KB)", "B.pdf (2 KB)"], missing: [] })
  })
  it("read and download only: login steps, Later / OK, Download; a file name may say 'Signed'", () => {
    for (const ok of ["Already inHere®?", "Next", "Verify", "Sign In", "Later", "OK", "Download"]) expect(inhereClickAllowed(ok).ok, ok).toBe(true)
    expect(inhereClickAllowed(["S Signed Copies.pdf (1.66 MB)"], "document").ok).toBe(true)
    expect(inhereClickAllowed(["Reply"], "document").ok).toBe(false)
    for (const no of ["Reply", "Send", "Upload", "Sign", "Sign Document", "Accept", "Approve", "First Time inHere®?", "Forgot Your Password?", "Pay Now", "Delete", "S Signed Copies.pdf", "Dashboard"]) expect(inhereClickAllowed(no).ok, no).toBe(false)
  })
  it("block page and failed login are recognised; the normal login page is neither", () => {
    expect(blockedText("Web Page Blocked\nAttack ID: 20000051\nMessage ID: 000123")).toBe(true)
    expect(blockedText("403 Forbidden")).toBe(true)
    expect(blockedText("Sign in to your account\nEmail address")).toBe(false)
    expect(loginFailedText("Unable to sign in")).toBe(true)
    expect(loginFailedText("Verify with Email\nSend me an email")).toBe(true)
    expect(loginFailedText("Sign in to your account\nVerify with your password\nryan@lrghomes.com\nPassword")).toBe(false)
  })
  it("ps etime → seconds (leftover Chrome detection)", () => {
    expect(etimeSeconds("05:07")).toBe(307)
    expect(etimeSeconds("01:02:03")).toBe(3723)
    expect(etimeSeconds("2-00:00:01")).toBe(172801)
    expect(etimeSeconds("")).toBe(0)
  })
})

describe("requeueDecision — every inHere notice for a transaction carries the same link", () => {
  it("a finished job is requeued under the new email; queued/running/blocked are left alone", () => {
    expect(requeueDecision(null, "inhere")).toBe("insert")
    for (const s of ["done", "failed", "expired"]) expect(requeueDecision({ status: s }, "inhere")).toBe("requeue")
    for (const s of ["queued", "running", "blocked"]) expect(requeueDecision({ status: s }, "inhere")).toBe("leave")
    expect(requeueDecision({ status: "done" }, "docusign")).toBe("leave")
  })
})

describe("closing packages", () => {
  it("escrow's signed-documents package and its side", () => {
    expect(closingPackageSide("S Signed Copies.pdf")).toBe("seller")
    expect(closingPackageSide("B Signed Copies.pdf")).toBe("buyer")
    expect(closingPackageSide("Seller Signed Docs.pdf")).toBe("seller")
    expect(closingPackageSide("Buyers Signed Documents.pdf")).toBe("buyer")
    expect(closingPackageSide("Signed Copies.pdf", "Copies of Signed Docs - 5764 Halleck Dr")).toBe("unknown")
    expect(closingPackageSide("Seller Net Sheet.pdf")).toBeNull()
    expect(closingPackageSide("Prelim.pdf")).toBeNull()
    expect(closingPackageSide("Estimated Seller Statement.pdf")).toBeNull()
  })
  it("names and folder (date = the email's PT date)", () => {
    expect(closingNames({ property: "5764 Halleck Dr", side: "seller", receivedAt: "2026-12-03T18:16:23.000Z", stage: "estimated" })).toEqual({
      folder: "Properties/5764 Halleck Dr/Closing",
      packageName: "Closing - Seller signed documents 2026-12-03.pdf",
      statementName: "5764 Halleck Dr Seller Statement 2026-12-03 estimated.pdf",
    })
    const late = closingNames({ property: "2116 Quito Rd", side: "buyer", receivedAt: "2026-12-04T05:30:00.000Z", stage: "final" })
    expect(late.packageName).toBe("Closing - Buyer signed documents 2026-12-03.pdf") // 9:30 PM PT on the 3rd
    expect(late.statementName).toBe("2116 Quito Rd Buyer Statement 2026-12-03 FINAL.pdf")
    expect(CLOSING_SUBFOLDER).toBe("Closing")
    expect(PROPERTY_SUBFOLDERS).toContain("Closing")
  })
  it("statement pages from the model's read are checked", () => {
    expect(statementPages({ found: true, first_page: 1, page_count: 2 }, 53)).toEqual([1, 2])
    expect(statementPages({ found: true, first_page: 2, page_count: 3 }, 3)).toEqual([2, 3])
    expect(statementPages({ found: true, first_page: 1, page_count: 40 }, 53)).toEqual([1])
    expect(statementPages({ found: false, first_page: 1, page_count: 2 }, 53)).toEqual([])
    expect(statementPages({ found: true, first_page: 0, page_count: 2 }, 53)).toEqual([])
    expect(statementPages(null, 53)).toEqual([])
  })
  it("money line for the card", () => {
    expect(moneyLine({ stage: "estimated", net_to_seller: 169782.12 }, "seller")).toBe("Net to seller: $169,782.12 (estimated)")
    expect(moneyLine({ stage: "final", cash_to_close: "1,234.5" }, "buyer")).toBe("Buyer's cash to close: $1,234.50 (final)")
    expect(moneyLine({ stage: "estimated", net_to_seller: null }, "seller")).toBeNull()
    expect(amountOf("(1,000.00)")).toBe(-1000)
    expect(amountOf("n/a")).toBeNull()
  })
})
