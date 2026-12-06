// Cold-email rounds (Ryan 2026-12-06): email #1 goes to the whole cold list,
// then email #2 goes to the whole cold list, then the list waits for the next
// two to be written. Three alerts, each once per round:
//   t2_started      — nobody is left waiting for #1, so #2 starts
//   three_quarters  — #2 has reached three-quarters of the list (time to write the next two)
//   done            — everyone has had both
// State lives in campaign_settings under COLD_ROUND_KEY:
//   { number, started_at, alerts: { t2_started, three_quarters, done } }  (each alert = the day it fired)

export const COLD_ROUND_KEY = "cold_round"

/** Count where the cold list stands. `touches` = touch_number of every sendable cold contact. Pure. */
export function roundCounts(touches, coldTouches = 2) {
  let waitingFirst = 0
  let between = 0
  let finished = 0
  for (const t of touches ?? []) {
    const n = Number(t) || 0
    if (n <= 0) waitingFirst++
    else if (n < coldTouches) between++
    else finished++
  }
  return { waitingFirst, between, finished, total: waitingFirst + between + finished }
}

/** Which alerts are due now and have not fired this round. Pure. Returns [{ key, text }]. */
export function roundAlerts(counts, state, { coldTouches = 2 } = {}) {
  const fired = state?.alerts ?? {}
  const out = []
  const { waitingFirst, between, finished, total } = counts
  if (!total || waitingFirst > 0) return out // email #1 is still going out (or the list is empty)
  const n = state?.number ?? 1
  if (!fired.t2_started && between > 0) {
    out.push({ key: "t2_started", text: `📬 Cold email, round ${n}: everyone on the list has had email #1 (${total} people). Email #2 starts going out now.` })
  }
  if (!fired.three_quarters && coldTouches > 1 && finished / total >= 0.75 && between > 0) {
    out.push({ key: "three_quarters", text: `📬 Cold email, round ${n}: email #2 has reached three-quarters of the list (${finished} of ${total}). Time to write the next two emails.` })
  }
  if (!fired.done && between === 0 && finished > 0) {
    out.push({ key: "done", text: `📬 Cold email, round ${n} is finished: all ${total} people have had both emails. Nothing more goes out until the next two are written.` })
  }
  return out
}

/** State after the given alerts fired on `day`. Pure. */
export function withRoundAlerts(state, keys, day) {
  const alerts = { ...(state?.alerts ?? {}) }
  for (const k of keys) alerts[k] = day
  return { number: 1, started_at: null, ...(state ?? {}), alerts }
}
