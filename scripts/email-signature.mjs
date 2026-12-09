// Ryan's email signature block for the automatic agent emails (Ryan
// 2026-12-08: "a proper signature block… my agent picture that's on the
// website… people are more likely to respond if they see a face and a
// website they can click"). Used by the cold emails (scripts/campaign-gmail.mjs,
// buys) and the warm emails (scripts/warm-email.mjs, offers).
//
// The photo and the logo travel inline (multipart/related, cid:) like the
// warm email's Christmas header — no remote image to load. Photo = the website
// headshot (lrg-homes-website/assets/images/ryan-headshot.jpg) cropped to the
// face, 160×160, shown at 72 px. Logo (Ryan 12-8: "we need the LRG Homes logo")
// = the site's lrg-logo.png trimmed and put on white (a see-through black logo
// vanishes in dark-mode mail apps), 260×120, shown at 96 px under his name.

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
export const SIG_PHOTO = path.join(REPO_ROOT, "public/email/signature-ryan.jpg")
export const SIG_CID = "ryan-photo@lrghomes"
export const SIG_LOGO = path.join(REPO_ROOT, "public/email/signature-logo.png")
export const LOGO_CID = "lrg-logo@lrghomes"
export const SITE_URL = "https://www.lrghomes.com"
export const SITE_LABEL = "lrghomes.com"

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
const telHref = (display) => {
  const d = String(display).replace(/\D/g, "")
  return d.length === 10 ? `tel:+1${d}` : d.length === 11 && d.startsWith("1") ? `tel:+${d}` : null
}

/**
 * The HTML block: photo on the left; name, company, phone and a real link to
 * the website on the right. `phoneLabel` e.g. "Call or text: " (cold) or ""
 * (warm). `footer` = a small grey line under it (the cold opt-out line).
 */
export function signatureHtml({ phone, phoneLabel = "", footer = "", link = true }) {
  const tel = telHref(phone)
  const phoneHtml = tel ? `<a href="${tel}" style="color:#222;text-decoration:none">${esc(phone)}</a>` : esc(phone)
  return (
    `<table cellpadding="0" cellspacing="0" border="0" role="presentation" style="margin-top:14px;border-collapse:collapse;font-family:Arial,sans-serif;font-size:13px;line-height:1.45;color:#222">` +
    `<tr>` +
    `<td style="padding:0 12px 0 0;vertical-align:middle"><img src="cid:${SIG_CID}" width="72" height="72" alt="Ryan LaRocca" style="display:block;width:72px;height:72px;border-radius:36px"></td>` +
    `<td style="padding:0 0 0 12px;vertical-align:middle;border-left:2px solid #d9d9d9">` +
    `<div style="font-size:14px;font-weight:bold;color:#111">Ryan LaRocca</div>` +
    `<div style="margin:4px 0 3px"><img src="cid:${LOGO_CID}" width="96" height="44" alt="LRG Homes" style="display:block;width:96px;height:44px"></div>` +
    `<div>${esc(phoneLabel)}${phoneHtml}</div>` +
    (link ? `<div><a href="${SITE_URL}" style="color:#1a5fb4">${SITE_LABEL}</a></div>` : "") +
    `</td>` +
    `</tr>` +
    `</table>` +
    (footer ? `<div style="margin-top:10px;font-size:12px;color:#888">${esc(footer)}</div>` : "")
  )
}

/** The plain-text twin (the text/plain part). */
export function signatureText({ phone, phoneLabel = "", footer = "", link = true }) {
  return ["Ryan LaRocca", "LRG Homes", `${phoneLabel}${phone}`, ...(link ? [SITE_LABEL] : [])].join("\n") + (footer ? `\n\n${footer}` : "")
}

const imagePart = (file, type, cid, name) => [
  `Content-Type: ${type}; name="${name}"`,
  "Content-Transfer-Encoding: base64",
  `Content-ID: <${cid}>`,
  `Content-Disposition: inline; filename="${name}"`,
  "",
  fs.readFileSync(file).toString("base64").replace(/.{76}/g, "$&\r\n"),
]

/** The signature's inline images (photo + logo) as MIME parts, each opened by `--<rel>`; the caller closes the multipart. */
export function signaturePartLines(rel) {
  return [
    `--${rel}`,
    ...imagePart(SIG_PHOTO, "image/jpeg", SIG_CID, "ryan-larocca.jpg"),
    `--${rel}`,
    ...imagePart(SIG_LOGO, "image/png", LOGO_CID, "lrg-homes.png"),
  ]
}

const b64Text = (s) => Buffer.from(s, "utf8").toString("base64").replace(/.{76}/g, "$&\r\n")
const boundary = (tag) => `${tag}_${Math.random().toString(36).slice(2, 12)}${Date.now().toString(36)}`

/**
 * A full message: multipart/related { multipart/alternative { text, html }, photo, logo }.
 * `headers` = From/To/Subject/extra lines, in order.
 */
export function buildSignedMime({ headers, text, html }) {
  const alt = boundary("alt"), rel = boundary("rel")
  return [
    ...headers,
    "MIME-Version: 1.0",
    `Content-Type: multipart/related; boundary="${rel}"`,
    "",
    `--${rel}`,
    `Content-Type: multipart/alternative; boundary="${alt}"`,
    "",
    `--${alt}`,
    'Content-Type: text/plain; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    b64Text(text),
    `--${alt}`,
    'Content-Type: text/html; charset="UTF-8"',
    "Content-Transfer-Encoding: base64",
    "",
    b64Text(html),
    `--${alt}--`,
    ...signaturePartLines(rel),
    `--${rel}--`,
    "",
  ].join("\r\n")
}

// The cold signature as makeSignature() (scripts/campaign-touches.mjs) writes
// it into every draft: "Ryan LaRocca, LRG Homes\nCall or text: <line>\nReply
// "remove" anytime to opt out." Drafts keep that text (lint + stored bodies
// stay as they are); the send path swaps it for the full block.
const COLD_SIG_RE = /\n\nRyan LaRocca, LRG Homes\nCall or text: ([^\n]+)\n(Reply "remove"[^\n]*)\s*$/

/** Split a cold body into { main, phone, footer } when it ends with the stock signature; null otherwise. */
export function splitColdSignature(body) {
  const m = COLD_SIG_RE.exec(String(body ?? "").replace(/\r\n/g, "\n"))
  if (!m) return null
  return { main: String(body).replace(/\r\n/g, "\n").slice(0, m.index), phone: m[1].trim(), footer: m[2].trim() }
}
