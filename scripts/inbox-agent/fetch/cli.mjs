#!/usr/bin/env node
// Manual test for the link fetcher (runs on the Mac mini — needs Google Chrome):
//   node scripts/inbox-agent/fetch/cli.mjs --url "<EmailStart link>" [--code 1234] [--headed] [--out /tmp/dir] [--no-new-link]
// Prints each step, writes every document it pulled into --out (default
// /tmp/inbox-fetch/cli-<ts>/files), and the screenshot paths. No DB, no Drive.
// An expired link makes the flow click SEND NEW LINK (DocuSign emails ryan@ a
// fresh one) and exit with `needs: new_link`; --no-new-link only looks.
//
// f8 photo deliveries (no browser, plain fetch — briefs/BRIEF_INBOX_MEDIA_DELIVERY_2026-10-15.md):
//   node scripts/inbox-agent/fetch/cli.mjs --url "<download-center url>" --out /tmp/halleck-photos
// writes MLS/ and Print/ under --out with the photographer's filenames and prints the counts.
//
// HomeSentry inspection reports (tapinspect share page, headless Chrome — briefs/BRIEF_INBOX_VENDOR_FILING_TAPINSPECT_2026-10-16.md Part B):
//   node scripts/inbox-agent/fetch/cli.mjs --url "https://app.tapinspect.com/shares/<uuid>" --out /tmp/halleck-report
// exits with `needs: payment` while the report is gated behind the invoice / agreement.
//
// inHere (Chicago Title's portal — its own normally launched Chrome attached over CDP, never browser.mjs):
//   node scripts/inbox-agent/fetch/cli.mjs --url "https://go.inhere.com/messagelogin/transactions/<id>/Messages" [--expect "S Signed Copies.pdf"] --out /tmp/x
// logs in with the Keychain password, downloads the listed documents (all of them without --expect).
// After a block page / failed login the worker parks every inHere job; a person clears it with:
//   node scripts/inbox-agent/fetch/cli.mjs --inhere-unblock
//
// One-time login (Phase 1b — Ryan runs this once on the mini over screen share):
//   node scripts/inbox-agent/fetch/cli.mjs --login --headed
// Opens https://account.docusign.com in the agent's persistent Chrome profile
// (~/.lrg/browser-profiles/inbox-agent, or $INBOX_BROWSER_PROFILE) and waits
// up to 10 min for the URL to leave the login flow, then exits. After that,
// app.docusign.com links open and the expired-link page's LOG IN route works
// for the worker too. Nothing is clicked by the script itself.
import fs from "node:fs"
import path from "node:path"
import { openBrowser, profileDir } from "./browser.mjs"
import { detectProvider, fetchDocuments } from "./index.mjs"

const argv = process.argv.slice(2)
const opt = (n) => {
  const i = argv.indexOf(`--${n}`)
  if (i >= 0 && argv[i + 1] && !argv[i + 1].startsWith("--")) return argv[i + 1]
  const eq = argv.find((a) => a.startsWith(`--${n}=`))
  return eq ? eq.slice(n.length + 3) : null
}
const log = (...a) => console.log(new Date().toISOString(), ...a)

// --login: a human signs in; the script only opens the page and waits.
const LOGIN_URL = "https://account.docusign.com"
const LOGIN_FLOW_RE = /^https?:\/\/(account(-d|-s)?\.docusign\.com|[^/]+\/[^?#]*\b(login|logon|signin|sign-in|oauth|auth|password|mfa|verify)\b)/i
if (argv.includes("--login")) {
  const { page, close } = await openBrowser({ headed: true })
  log(`profile ${profileDir()} · opening ${LOGIN_URL} — log in to DocuSign in the Chrome window; waiting up to 10 min`)
  try {
    await page.goto(LOGIN_URL, { waitUntil: "domcontentloaded", timeout: 30_000 })
    await page.waitForURL((u) => !LOGIN_FLOW_RE.test(u.href), { timeout: 10 * 60_000 })
    await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => {})
    log(`logged in — landed on ${page.url()}; the profile now carries the DocuSign session`)
  } catch (e) {
    log(`gave up: ${e?.message || e} (still on ${page.url()})`)
    await close()
    process.exit(1)
  }
  await close()
  process.exit(0)
}

// --inhere-unblock: a person decided it is safe to try inHere again (never the worker on its own).
if (argv.includes("--inhere-unblock")) {
  const { loadEnvLocal, sb, setSetting, getSetting } = await import("../env.mjs")
  loadEnvLocal()
  const was = await getSetting("inhere")
  await setSetting("inhere", { blocked_at: null, reason: null, job_id: null, cleared_at: new Date().toISOString(), last_block: was.blocked_at ? { at: was.blocked_at, reason: was.reason } : was.last_block || null })
  const { data, error } = await sb().from("inbox_fetches").update({ status: "queued", attempts: 0, next_try_at: null, error: null, resolved_at: null }).eq("provider", "inhere").eq("status", "blocked").select("id")
  if (error) throw new Error(error.message)
  log(`inHere unblocked (was: ${was.blocked_at ? `${was.blocked_at} · ${was.reason}` : "not blocked"}); ${data?.length || 0} job(s) back on the queue`)
  process.exit(0)
}

const url = opt("url")
if (!url) {
  console.error('usage: node scripts/inbox-agent/fetch/cli.mjs --url "<link>" [--code 1234] [--headed] [--out /tmp/dir] [--no-new-link]\n       node scripts/inbox-agent/fetch/cli.mjs --login --headed')
  process.exit(2)
}
const provider = detectProvider(url)
if (!provider) {
  console.error(`no provider recognises ${url}`)
  process.exit(2)
}
const jobId = `cli-${Date.now()}`
const out = opt("out") || path.join("/tmp/inbox-fetch", jobId, "files")
log(`provider ${provider} · job ${jobId} · out ${out}`)
const r = await fetchDocuments({ url, provider, accessCode: opt("code"), jobId, log, headed: argv.includes("--headed"), sendNewLink: !argv.includes("--no-new-link"), expect: opt("expect") ? [opt("expect")] : [] })
if (!r.ok) {
  log(`FAILED: ${r.error}${r.needs ? ` (needs: ${r.needs})` : ""}`)
  if (r.screenshots?.length) log(`last screenshot: ${r.screenshots.at(-1)}`)
  process.exit(1)
}
fs.mkdirSync(out, { recursive: true })
if (r.sets) {
  // Media provider: one subdir per set, photographer filenames kept.
  for (const s of r.sets) {
    const dir = path.join(out, s.set)
    fs.mkdirSync(dir, { recursive: true })
    let bytes = 0
    for (const f of s.files) {
      fs.writeFileSync(path.join(dir, f.filename.replace(/[\\/:*?"<>|]/g, "-")), f.bytes)
      bytes += f.bytes.length
    }
    log(`  ${s.set}: ${s.files.length} file(s) · ${(bytes / 1024 / 1024).toFixed(1)} MB → ${dir}`)
  }
  log(`done: page says ${r.counts.page} images · MLS ${r.counts.mls} · Print ${r.counts.print} · groups ${r.groups.join(", ")} · steps ${r.steps.join(" → ")}`)
  process.exit(0)
}
for (const f of r.files) {
  const file = path.join(out, f.filename.replace(/[\\/:*?"<>|]/g, "-"))
  fs.writeFileSync(file, f.bytes)
  log(`  ${f.filename} · ${f.mime} · ${f.bytes.length} bytes → ${file}`)
}
log(`done: ${r.files.length} file(s) · steps ${r.steps.join(" → ")}${r.screenshots?.length ? ` · screenshots in ${path.dirname(r.screenshots[0])}` : ""}`)
