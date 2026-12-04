// Inbox Agent — the inHere (Chicago Title / FNF title portal) flow (Ryan 2026-12-03).
//
//   fetchInHere({ url, expect, jobId, log })
//     → { ok: true,  files: [{ filename, mime, bytes }], missing: [names], screenshots, steps }
//     → { ok: false, error, needs: "blocked" | "login_failed" | null, screenshots, steps }
//
// Chicago Title sends documents only as a Zix "notification waiting inHere"
// email; the PDFs sit behind a login on go.inhere.com. Proven by hand
// 2026-12-03 (Halleck + Quito seller signed copies), see memory
// inhere-chicago-title-portal.md:
//
//   * NEVER a Playwright-launched browser (browser.mjs openBrowser, any
//     launchPersistentContext / channel chrome, headless or not). In November
//     that got the "Web Page Blocked / Attack ID" page and then a ban on the
//     whole home IP. What works is a normally launched Google Chrome (own
//     persistent profile, remote-debugging port, headed, no stealth flags)
//     that Playwright only ATTACHES to over CDP. Chrome is killed after.
//   * Login (Okta widget): /MessageLogin → "Already inHere?" → identifier
//     (ryan@lrghomes.com) → submit → password (mini Keychain, service
//     "inhere") → submit. The persistent profile may keep the session, so the
//     flow handles "already logged in" too.
//   * Pop-ups: "Select your role" → Later; a red "Network error (500) …
//     milestones" box → OK. A .modal-mask covers the page until both close.
//   * Each document is a `.document-link` span ("S Signed Copies.pdf (1.66 MB)").
//     Clicking opens a viewer with a "Download" link. Downloads are allowed
//     with CDP Browser.setDownloadBehavior; the file lands in the download dir
//     under its own name (Playwright's saveAs fails ENOENT — read the dir).
//
// Guard rails: read and download only. Clicks go through inhereClickAllowed —
// never Reply / Send / Upload / Sign / Accept / anything that changes portal
// state. A block page or a failed login returns needs "blocked" /
// "login_failed" at once: the worker parks every inHere job and sends ONE
// alert; nothing retries a block automatically.
import { execFile, spawn } from "node:child_process"
import fs from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { makeShooter, mimeFor } from "./browser.mjs"
import { inhereDocKey, inhereMessagesUrl, inhereTransactionId } from "./providers.mjs"

export const INHERE_JOB_TIMEOUT_MS = 6 * 60_000
export const INHERE_EMAIL = "ryan@lrghomes.com"
export const CHROME_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
export function inhereProfileDir() {
  return process.env.INHERE_CHROME_PROFILE || path.join(os.homedir(), ".inbox-agent", "inhere-chrome")
}

export const SELECTORS = {
  /** "Already inHere®?" on /MessageLogin (the other card is "First Time inHere®?" = sign up — never). */
  alreadyInHere: /already\s+inhere/i,
  identifier: 'input[name="identifier"]',
  password: 'input[name="credentials.passcode"]',
  submit: 'input[type="submit"]:visible, button[type="submit"]:visible',
  modalMask: ".modal-mask",
  documentLink: ".document-link",
  download: /^\s*download\s*$/i,
}

/** Any of these on the page = the firewall / IP block. Stop at once, never retry. */
export const BLOCK_RE = /web page blocked|attack id|request rejected|access denied|\b403\b\s*forbidden|forbidden\s*\(403\)|your (?:ip|request) (?:has been|was) blocked/i
/** A login that did not take: wrong password, locked account, or a second factor the agent can't answer. */
export const LOGIN_FAIL_RE = /unable to sign in|incorrect (?:username|password)|invalid (?:username|password|credentials)|password (?:is )?incorrect|account (?:is )?locked|too many (?:attempts|failed)|verify with (?:email|sms|phone|okta verify|google authenticator)|enter (?:the )?(?:verification )?code|security question/i

/** Pure: is the page text a block page? */
export function blockedText(text) {
  return BLOCK_RE.test(String(text || ""))
}
/** Pure: does the page text say the login failed (or wants a factor the agent can't give)? */
export function loginFailedText(text) {
  return LOGIN_FAIL_RE.test(String(text || ""))
}

// ---------------------------------------------------------------- click allowlist
// Labels the flow may click. Document links are judged on their own (a file
// name like "S Signed Copies.pdf" contains "Signed", which the refuse list
// would otherwise catch).
const ALLOW = [/^already inhere\s*\??$/i, /^(next|sign in|log ?in|verify)$/i, /^later$/i, /^(ok|okay|close|got it|dismiss)$/i, /^download$/i]
const REFUSE = /reply|send|upload|attach|sign(?!\s*in\b)|accept|approve|decline|reject|delete|remove|pay\b|payment|wire|confirm|complete|submit order|new message|compose|create (?:an )?account|first time|forgot|reset/i
const FILE_LABEL_RE = /\.(pdf|docx?|xlsx?|csv|zip|jpe?g|png|tiff?)\s*(?:\(\s*[\d.,]+\s*(?:bytes|[KMG]?B)\s*\))?$/i

function cleanLabel(label) {
  return String(label || "").replace(/[®™]/g, "").replace(/\s+/g, " ").trim()
}
/**
 * {ok} when the flow may click an element with these labels.
 * `kind` "document" = a `.document-link` (file name label); "control" = anything else.
 */
export function inhereClickAllowed(labels, kind = "control") {
  const list = (Array.isArray(labels) ? labels : [labels]).map(cleanLabel).filter(Boolean)
  if (!list.length) return { ok: false, why: "empty label" }
  if (kind === "document") {
    return list.some((l) => FILE_LABEL_RE.test(l)) ? { ok: true } : { ok: false, why: `not a file name: ${list.map((l) => `"${l}"`).join(" / ")}` }
  }
  for (const l of list) if (REFUSE.test(l)) return { ok: false, why: `refused: "${l}"` }
  for (const l of list) if (ALLOW.some((re) => re.test(l))) return { ok: true }
  return { ok: false, why: `not on the inHere allowlist: ${list.map((l) => `"${l}"`).join(" / ")}` }
}

/**
 * Which portal document links to download: every one the email listed (by
 * name, size suffix ignored), or all of them when the email listed none.
 * Returns { take: [label], missing: [email names not on the page] }.
 */
export function pickDocuments(pageLabels, expect = []) {
  const labels = [...new Set((pageLabels || []).map((l) => cleanLabel(l)).filter(Boolean))]
  if (!expect?.length) return { take: labels, missing: [] }
  const take = []
  const missing = []
  for (const want of expect) {
    const hit = labels.find((l) => inhereDocKey(l) === inhereDocKey(want))
    if (hit) {
      if (!take.includes(hit)) take.push(hit)
    } else missing.push(want)
  }
  return { take, missing }
}

// ---------------------------------------------------------------- chrome
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.unref()
    srv.on("error", reject)
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address()
      srv.close(() => resolve(port))
    })
  })
}
function run(bin, args, timeout = 20_000) {
  return new Promise((resolve, reject) => execFile(bin, args, { timeout }, (e, out) => (e ? reject(e) : resolve(String(out)))))
}
/** "[[dd-]hh:]mm:ss" (ps etime) → seconds. Pure. */
export function etimeSeconds(etime) {
  const m = /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/.exec(String(etime || ""))
  if (!m) return 0
  return (Number(m[1] || 0) * 24 + Number(m[2] || 0)) * 3600 + Number(m[3]) * 60 + Number(m[4])
}
/** Chrome processes already on this profile: [{pid, age}] (a manual run, or one a crashed job left behind). */
async function profileProcesses(dir) {
  let out = ""
  try {
    out = await run("/usr/bin/pgrep", ["-f", `user-data-dir=${dir}`])
  } catch {
    return [] // pgrep exits 1 when nothing matches
  }
  const procs = []
  for (const pid of out.split(/\s+/).filter(Boolean)) {
    const et = await run("/bin/ps", ["-o", "etime=", "-p", pid]).catch(() => "")
    procs.push({ pid: Number(pid), age: etimeSeconds(et) })
  }
  return procs
}
/** A job never runs longer than INHERE_JOB_TIMEOUT_MS: a Chrome older than that on our profile is a leftover → kill it. A younger one is a live run → busy. */
async function profileInUse(dir) {
  const procs = await profileProcesses(dir)
  if (!procs.length) return false
  if (procs.every((p) => p.age * 1000 > INHERE_JOB_TIMEOUT_MS + 60_000)) {
    await run("/usr/bin/pkill", ["-f", `user-data-dir=${dir}`]).catch(() => {})
    await new Promise((r) => setTimeout(r, 2_000))
    return (await profileProcesses(dir)).length > 0
  }
  return true
}
/** The inHere password from the mini's login Keychain (never logged, never stored). No `timeout` binary on the mini. */
export async function keychainPassword() {
  const out = await run("/usr/bin/security", ["find-generic-password", "-s", "inhere", "-a", INHERE_EMAIL, "-w"])
  const pw = out.replace(/\n$/, "")
  if (!pw) throw new Error("no inHere password in the Keychain")
  return pw
}

/** Launch Chrome the normal way and attach Playwright over CDP. Returns {browser, context, page, close}. */
async function launchAttached(url, log) {
  const dir = inhereProfileDir()
  fs.mkdirSync(dir, { recursive: true })
  if (await profileInUse(dir)) throw new Error(`a Chrome is already running on ${dir} — try again later`)
  const port = await freePort()
  const child = spawn(CHROME_BIN, [`--user-data-dir=${dir}`, `--remote-debugging-port=${port}`, "--no-first-run", "--no-default-browser-check", url], { stdio: "ignore", detached: false })
  let exited = false
  // The worker process may exit (job timeout) before this flow's finally runs: never leave Chrome behind.
  const onExit = () => {
    try {
      if (!exited) child.kill("SIGTERM")
    } catch {}
  }
  process.once("exit", onExit)
  child.on("exit", () => {
    exited = true
    process.removeListener("exit", onExit)
  })
  const kill = async () => {
    try {
      if (!exited) child.kill("SIGTERM")
    } catch {}
    for (let i = 0; i < 20 && !exited; i++) await new Promise((r) => setTimeout(r, 250))
    if (!exited) {
      try {
        child.kill("SIGKILL")
      } catch {}
    }
    await run("/usr/bin/pkill", ["-f", `user-data-dir=${dir}`]).catch(() => {})
  }
  const { chromium } = await import("playwright")
  let browser = null
  for (let i = 0; i < 40 && !browser; i++) {
    await new Promise((r) => setTimeout(r, 500))
    if (exited) break
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 5_000 }).catch(() => null)
  }
  if (!browser) {
    await kill()
    throw new Error("Chrome did not open its debugging port")
  }
  log(`[fetch] inhere: Chrome up on port ${port} (profile ${dir})`)
  const context = browser.contexts()[0]
  context.setDefaultTimeout(15_000)
  let page = null
  for (let i = 0; i < 20 && !page; i++) {
    page = context.pages().find((p) => /inhere\.com/i.test(p.url())) || null
    if (!page) await new Promise((r) => setTimeout(r, 500))
  }
  page = page || context.pages()[0] || (await context.newPage())
  const close = async () => {
    await browser.close().catch(() => {}) // disconnects only; Chrome is ours to kill
    await kill()
  }
  return { browser, context, page, close }
}

// ---------------------------------------------------------------- page helpers
async function bodyText(page) {
  return page.locator("body").innerText({ timeout: 5_000 }).catch(() => "")
}
async function settle(page, ms = 1_500) {
  await page.waitForLoadState("domcontentloaded", { timeout: 15_000 }).catch(() => {})
  await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {})
  await page.waitForTimeout(ms)
}
async function labelsOf(locator) {
  const out = []
  const text = (await locator.innerText({ timeout: 2_000 }).catch(() => "")) || ""
  if (text.trim()) out.push(text)
  const attrs = await locator.evaluate((el) => [el.getAttribute("aria-label"), el.getAttribute("title"), el.getAttribute("value")], { timeout: 2_000 }).catch(() => [])
  for (const a of attrs || []) if (a && String(a).trim()) out.push(String(a))
  return out
}
async function safeClick(locator, { kind = "control", expect = "", log = () => {}, timeout = 10_000 } = {}) {
  const labels = await labelsOf(locator)
  const check = inhereClickAllowed(labels.length ? labels : [expect], kind)
  if (!check.ok) {
    log(`[fetch] inhere: click refused (${check.why})${expect ? ` — wanted "${expect}"` : ""}`)
    return false
  }
  await locator.click({ timeout, noWaitAfter: true })
  return true
}
/** A block page, or the browser's own error page (connection refused = the IP ban shape). */
async function blockCheck(page) {
  const url = page.url()
  if (/^chrome-error:/i.test(url)) return "the browser could not reach go.inhere.com (connection refused — possibly an IP block)"
  const text = await bodyText(page)
  if (blockedText(text)) return `block page: ${(BLOCK_RE.exec(text) || [""])[0]}`
  return null
}

/** Close the "Select your role" (Later) and "Network error" (OK) pop-ups; true when no mask is left. */
async function clearModals(page, log) {
  for (let i = 0; i < 6; i++) {
    const mask = page.locator(SELECTORS.modalMask).first()
    if (!(await mask.isVisible().catch(() => false))) {
      // The red error box is not always inside a mask.
      const ok = page.getByRole("button", { name: /^\s*ok\s*$/i }).first()
      if (await ok.isVisible().catch(() => false)) {
        await safeClick(ok, { expect: "OK", log })
        await page.waitForTimeout(800)
        continue
      }
      return true
    }
    let clicked = false
    for (const re of [/^\s*later\s*$/i, /^\s*ok\s*$/i, /^\s*close\s*$/i, /^\s*got it\s*$/i]) {
      const btn = page.getByRole("button", { name: re }).first()
      const loc = (await btn.isVisible().catch(() => false)) ? btn : page.getByText(re).first()
      if (await loc.isVisible().catch(() => false)) {
        if (await safeClick(loc, { expect: re.source, log })) {
          clicked = true
          break
        }
      }
    }
    await page.waitForTimeout(clicked ? 1_000 : 1_500)
    if (!clicked && i >= 2) return !(await page.locator(SELECTORS.modalMask).first().isVisible().catch(() => false))
  }
  return !(await page.locator(SELECTORS.modalMask).first().isVisible().catch(() => false))
}

/** Type like a person (small per-key delay). The field is emptied first — the persistent
 *  profile pre-fills the email (first live run 2026-12-03 typed it twice → "Unable to sign in"). */
async function typeInto(page, selector, value) {
  const field = page.locator(selector).first()
  if ((await field.inputValue({ timeout: 5_000 }).catch(() => "")) === value) return
  await field.click({ timeout: 10_000 })
  await page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A")
  await page.keyboard.press("Backspace")
  if (await field.inputValue({ timeout: 5_000 }).catch(() => "")) await field.fill("")
  await page.keyboard.type(value, { delay: 60 })
}

/**
 * Log in when the page is the login flow. Returns null on success (or when
 * already logged in), else { needs, error }.
 */
async function ensureLoggedIn(page, txUrl, log, shooter, steps) {
  const onLogin = () => /\/messagelogin\b|\/login\b|okta/i.test(page.url())
  if (!onLogin()) return null
  steps.push("login")
  const already = page.getByText(SELECTORS.alreadyInHere).first()
  if (await already.isVisible().catch(() => false)) {
    if (!(await safeClick(already, { expect: "Already inHere?", log }))) return { needs: "login_failed", error: "the login page's “Already inHere?” control was refused" }
    await page.waitForTimeout(2_500)
  }
  const ident = page.locator(SELECTORS.identifier).first()
  if (await ident.isVisible({ timeout: 8_000 }).catch(() => false)) {
    await typeInto(page, SELECTORS.identifier, INHERE_EMAIL)
    await page.waitForTimeout(600)
    const sub = page.locator(SELECTORS.submit).first()
    if (!(await safeClick(sub, { expect: "Next", log }))) return { needs: "login_failed", error: "the identifier submit button was refused" }
    await page.waitForTimeout(4_000)
  }
  const blocked = await blockCheck(page)
  if (blocked) return { needs: "blocked", error: blocked }
  const pwField = page.locator(SELECTORS.password).first()
  if (!(await pwField.isVisible({ timeout: 10_000 }).catch(() => false))) {
    await shooter.shot("no-password-field")
    const text = await bodyText(page)
    return { needs: "login_failed", error: loginFailedText(text) ? `login stopped: ${(LOGIN_FAIL_RE.exec(text) || [""])[0]}` : "no password field after the email step" }
  }
  let pw
  try {
    pw = await keychainPassword()
  } catch (e) {
    return { needs: "login_failed", error: e.message }
  }
  await typeInto(page, SELECTORS.password, pw)
  pw = null
  await page.waitForTimeout(600)
  const sub = page.locator(SELECTORS.submit).first()
  if (!(await safeClick(sub, { expect: "Verify", log }))) return { needs: "login_failed", error: "the password submit button was refused" }
  // Lands on /Transactions/<id>/Messages (or the dashboard).
  await page.waitForURL((u) => /\/transactions\/\d+|\/dashboard/i.test(u.pathname) && !/messagelogin/i.test(u.pathname), { timeout: 30_000 }).catch(() => {})
  await settle(page, 2_000)
  const blocked2 = await blockCheck(page)
  if (blocked2) return { needs: "blocked", error: blocked2 }
  if (onLogin()) {
    await shooter.shot("login-failed")
    const text = await bodyText(page)
    return { needs: "login_failed", error: loginFailedText(text) ? `login failed: ${(LOGIN_FAIL_RE.exec(text) || [""])[0]}` : "still on the login page after the password" }
  }
  log(`[fetch] inhere: logged in → ${page.url()}`)
  return null
}

/** Wait for a finished file to appear in `dir` (no .crdownload, size steady). */
async function waitForDownload(dir, before, timeoutMs = 60_000) {
  const t0 = Date.now()
  let last = null
  while (Date.now() - t0 < timeoutMs) {
    const files = fs.readdirSync(dir).filter((f) => !before.has(f) && !/\.(crdownload|tmp|part)$/i.test(f) && !f.startsWith("."))
    const busy = fs.readdirSync(dir).some((f) => /\.crdownload$/i.test(f))
    if (files.length && !busy) {
      const f = files[0]
      const size = fs.statSync(path.join(dir, f)).size
      if (last && last.f === f && last.size === size && size > 0) return path.join(dir, f)
      last = { f, size }
    }
    await new Promise((r) => setTimeout(r, 700))
  }
  return null
}

/**
 * @param {{ url: string, expect?: string[], jobId?: string, log?: Function }} args
 */
export async function fetchInHere({ url, expect = [], jobId = "job", log = () => {} }) {
  const steps = []
  const shots = []
  const txId = inhereTransactionId(url)
  if (!txId) return { ok: false, error: `not an inHere transaction link: ${url}`, needs: null, screenshots: shots, steps }
  const txUrl = inhereMessagesUrl(txId)
  const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), `inhere-dl-${String(jobId).replace(/[^a-z0-9_-]/gi, "_")}-`))
  let session
  try {
    session = await launchAttached(url, log)
  } catch (e) {
    fs.rmSync(dlDir, { recursive: true, force: true })
    return { ok: false, error: e?.message || String(e), needs: null, screenshots: shots, steps }
  }
  const { context, close } = session
  let page = session.page
  const shooter = makeShooter(page, jobId)
  const fail = (needs, error) => ({ ok: false, error, needs, screenshots: shooter.shots, steps })
  try {
    await settle(page, 3_000)
    await shooter.shot("open")
    let blocked = await blockCheck(page)
    if (blocked) {
      await shooter.shot("blocked")
      return fail("blocked", blocked)
    }
    steps.push("open")
    const login = await ensureLoggedIn(page, txUrl, log, shooter, steps)
    if (login) {
      await shooter.shot(login.needs)
      return fail(login.needs, login.error)
    }
    if (!new URL(page.url()).pathname.toLowerCase().startsWith(`/transactions/${txId}/messages`)) {
      await page.goto(txUrl, { waitUntil: "domcontentloaded", timeout: 30_000 })
      await settle(page, 3_000)
      blocked = await blockCheck(page)
      if (blocked) {
        await shooter.shot("blocked")
        return fail("blocked", blocked)
      }
      if (/messagelogin|login/i.test(page.url())) return fail("login_failed", "the portal sent the transaction page back to the login")
    }
    steps.push("messages")
    await page.locator(SELECTORS.documentLink).first().waitFor({ state: "attached", timeout: 20_000 }).catch(() => {})
    await clearModals(page, log)
    await shooter.shot("messages")
    const pageLabels = await page.locator(SELECTORS.documentLink).allInnerTexts().catch(() => [])
    const { take, missing } = pickDocuments(pageLabels, expect)
    log(`[fetch] inhere: ${pageLabels.length} document link(s) on the page; taking ${take.length}${missing.length ? `; missing ${missing.join(", ")}` : ""}`)
    if (!take.length) {
      await shooter.shot("no-documents")
      return fail(null, pageLabels.length ? `none of the listed documents (${expect.join(", ")}) are on the Messages page` : "no document links on the transaction's Messages page")
    }
    const cdp = await context.newCDPSession(page)
    await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: dlDir, eventsEnabled: true })
    const files = []
    for (const label of take) {
      if (!new URL(page.url()).pathname.toLowerCase().startsWith(`/transactions/${txId}/messages`)) {
        await page.goto(txUrl, { waitUntil: "domcontentloaded", timeout: 30_000 })
        await settle(page, 2_500)
        if ((blocked = await blockCheck(page))) return fail("blocked", blocked)
        await clearModals(page, log)
      }
      const before = new Set(fs.readdirSync(dlDir))
      const link = page.locator(SELECTORS.documentLink).filter({ hasText: label.replace(/\s*\([^)]*\)\s*$/, "") }).first()
      const popup = context.waitForEvent("page", { timeout: 8_000 }).catch(() => null)
      if (!(await safeClick(link, { kind: "document", expect: label, log }))) return fail(null, `document link “${label}” refused`)
      const opened = await popup
      const viewer = opened || page
      if (opened) {
        const s2 = await context.newCDPSession(opened).catch(() => null)
        await s2?.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: dlDir, eventsEnabled: true }).catch(() => {})
      }
      await settle(viewer, 2_500)
      if ((blocked = await blockCheck(viewer))) return fail("blocked", blocked)
      // The click may already have started the download (no viewer for some types).
      let file = await waitForDownload(dlDir, before, 3_000)
      if (!file) {
        await clearModals(viewer, log)
        const btn = viewer.getByRole("link", { name: SELECTORS.download }).or(viewer.getByRole("button", { name: SELECTORS.download })).first()
        const ctl = (await btn.isVisible({ timeout: 10_000 }).catch(() => false)) ? btn : viewer.getByText(SELECTORS.download).first()
        await shooter.shot(`viewer-${files.length + 1}`)
        if (!(await ctl.isVisible({ timeout: 5_000 }).catch(() => false))) return fail(null, `no Download control on the viewer for “${label}”`)
        if (!(await safeClick(ctl, { expect: "Download", log }))) return fail(null, `Download control refused for “${label}”`)
        file = await waitForDownload(dlDir, before, 90_000)
      }
      if (!file) return fail(null, `the Download for “${label}” produced no file`)
      const bytes = fs.readFileSync(file)
      const filename = path.basename(file)
      files.push({ filename, mime: mimeFor(filename, bytes), bytes })
      steps.push(`download(${filename})`)
      log(`[fetch] inhere: downloaded ${filename} (${bytes.length} bytes)`)
      if (opened) await opened.close().catch(() => {})
      else await page.goBack({ timeout: 15_000 }).catch(() => {})
      await page.waitForTimeout(1_500)
    }
    await shooter.shot("done")
    return { ok: true, files, missing, screenshots: shooter.shots, steps }
  } catch (e) {
    await shooter.shot("error")
    return fail(null, e?.message || String(e))
  } finally {
    await close()
    fs.rmSync(dlDir, { recursive: true, force: true })
  }
}
