#!/usr/bin/env node
// Deal tracker watcher — entry point (briefs/BRIEF_deal-tracker-build_2026-11-30.md, Task 3).
//
// Normally runs inside the inbox agent's pass (scripts/inbox-agent/index.mjs main(),
// after resolveLoops). Standalone:
//   node scripts/deal-tracker/run.mjs              # one pass
//   node scripts/deal-tracker/run.mjs --dry-run    # print every write and every card, change nothing
//   node scripts/deal-tracker/run.mjs --batch-now  # run the morning batch now (even if it ran today)
//   node scripts/deal-tracker/run.mjs --texts-now  # skip the 14-minute gate on texts + email
import path from "node:path"
import { fileURLToPath } from "node:url"
import { runDealTracker } from "./watch.mjs"

/** The inbox agent's hook: one guarded call per pass. */
export async function dealTrackerPass({ dry = false, batchNow = false, textsNow = false } = {}) {
  const { realDeps } = await import("./deps.mjs")
  return runDealTracker(realDeps(), { dry, batchNow, textsNow })
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  const argv = process.argv.slice(2)
  const flag = (n) => argv.includes(`--${n}`)
  dealTrackerPass({ dry: flag("dry-run"), batchNow: flag("batch-now"), textsNow: flag("texts-now") })
    .then((stats) => console.log(JSON.stringify(stats)))
    .catch((e) => {
      console.error(new Date().toISOString(), "[deal-tracker] failed:", e?.stack || e?.message || e)
      process.exit(1)
    })
}
