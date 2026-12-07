// A small in-memory stand-in for the Supabase query builder, for unit tests
// that need real filtering (eq / neq / is / in / not / or / ilike / gte / lte
// / order / limit / range), inserts and updates. Unknown tables read as empty.
// Unknown builder methods throw, so a test never passes on a filter that was
// silently ignored. Made-up data only.
import type { SupabaseClient } from "@supabase/supabase-js"

type Row = Record<string, unknown>
type Pred = (r: Row) => boolean

let seq = 0
const newId = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`

function likeRe(pattern: string): RegExp {
  return new RegExp(`^${pattern.split("%").map(p => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`, "i")
}

function cmp(a: unknown, b: unknown): number {
  const x = a == null ? "" : String(a)
  const y = b == null ? "" : String(b)
  return x < y ? -1 : x > y ? 1 : 0
}

/** Split "a,b,and(c,d),e.in.(1,2)" on top-level commas. */
function splitTop(s: string): string[] {
  const out: string[] = []
  let depth = 0, cur = ""
  for (const ch of s) {
    if (ch === "(") depth++
    if (ch === ")") depth--
    if (ch === "," && depth === 0) { out.push(cur); cur = ""; continue }
    cur += ch
  }
  if (cur) out.push(cur)
  return out
}

function orTerm(term: string): Pred {
  const t = term.trim()
  if (t.startsWith("and(") && t.endsWith(")")) {
    const parts = splitTop(t.slice(4, -1)).map(orTerm)
    return r => parts.every(p => p(r))
  }
  const m = t.match(/^([a-z_]+)\.(not\.)?(eq|neq|is|gte|lte|gt|lt|in|ilike|like|cs)\.(.*)$/)
  if (!m) throw new Error(`memorySupabase: can't parse or-term "${t}"`)
  const [, col, not, op, raw] = m
  const val = raw
  let p: Pred
  switch (op) {
    case "eq": p = r => String(r[col] ?? "\u0000null") === val; break
    case "neq": p = r => r[col] != null && String(r[col]) !== val; break
    case "is": p = r => (val === "null" ? r[col] == null : String(r[col]) === val); break
    case "gte": p = r => r[col] != null && cmp(r[col], val) >= 0; break
    case "lte": p = r => r[col] != null && cmp(r[col], val) <= 0; break
    case "gt": p = r => r[col] != null && cmp(r[col], val) > 0; break
    case "lt": p = r => r[col] != null && cmp(r[col], val) < 0; break
    case "in": { const set = new Set(val.replace(/^\(|\)$/g, "").split(",")); p = r => set.has(String(r[col])); break }
    case "ilike": { const re = likeRe(val); p = r => re.test(String(r[col] ?? "")); break }
    case "like": { const re = likeRe(val); p = r => re.test(String(r[col] ?? "")); break }
    case "cs": { const want = val.replace(/^\{|\}$/g, "").split(",").filter(Boolean); p = r => Array.isArray(r[col]) && want.every(w => (r[col] as unknown[]).map(String).includes(w)); break }
    default: throw new Error(op)
  }
  return not ? (r => !p(r)) : p
}

export interface MemoryDb {
  sb: SupabaseClient
  tables: Record<string, Row[]>
  /** Every write, in order: [table, "insert" | "update" | "upsert" | "delete", rows]. */
  writes: [string, string, Row[]][]
}

/** A partial unique index: two rows matching `where` may not share `cols`. */
export interface MemoryUnique { cols: string[]; where?: (r: Row) => boolean }
class UniqueViolation { constructor(readonly error: { code: string; message: string }) {} }

export function memorySupabase(seed: Record<string, Row[]> = {}, opts: { unique?: Record<string, MemoryUnique[]>; beforeInsert?: (table: string, rows: Row[]) => void } = {}): MemoryDb {
  const tables: Record<string, Row[]> = {}
  for (const [k, v] of Object.entries(seed)) tables[k] = v.map(r => ({ ...r }))
  const writes: [string, string, Row[]][] = []
  const tableOf = (t: string) => (tables[t] ??= [])

  function builder(table: string) {
    const preds: Pred[] = []
    let mode: "select" | "insert" | "update" | "upsert" | "delete" = "select"
    let payload: Row[] = []
    let patch: Row = {}
    let order: [string, boolean][] = []
    let lim: number | null = null
    let from = 0
    let single: "one" | "maybe" | null = null
    let upsertOpts: { onConflict?: string; ignoreDuplicates?: boolean } = {}

    const run = () => {
      const rows = tableOf(table)
      if (mode === "insert") {
        opts.beforeInsert?.(table, payload)
        const made: Row[] = payload.map(r => ({ id: r.id ?? newId(), created_at: r.created_at ?? new Date().toISOString(), ...r }))
        for (const u of opts.unique?.[table] ?? []) {
          const applies = (r: Row) => (u.where ? u.where(r) : true) && u.cols.every(c => r[c] != null)
          for (const r of made.filter(applies)) {
            if (rows.some(x => applies(x) && u.cols.every(c => x[c] === r[c]))) {
              throw new UniqueViolation({ code: "23505", message: `duplicate key value violates unique constraint (${u.cols.join(", ")})` })
            }
          }
        }
        rows.push(...made)
        writes.push([table, "insert", made.map(r => ({ ...r }))])
        return made
      }
      if (mode === "upsert") {
        const keys = (upsertOpts.onConflict ?? "id").split(",")
        const out: Row[] = []
        for (const r of payload) {
          const hit = rows.find(x => keys.every(k => x[k] === r[k]))
          if (hit) { if (!upsertOpts.ignoreDuplicates) { Object.assign(hit, r); out.push(hit) } }
          else { const made = { id: newId(), ...r }; rows.push(made); out.push(made) }
        }
        writes.push([table, "upsert", out.map(r => ({ ...r }))])
        return out
      }
      let hits = rows.filter(r => preds.every(p => p(r)))
      if (mode === "update") {
        for (const r of hits) Object.assign(r, patch)
        writes.push([table, "update", hits.map(r => ({ ...r }))])
        return hits
      }
      if (mode === "delete") {
        tables[table] = rows.filter(r => !hits.includes(r))
        writes.push([table, "delete", hits])
        return hits
      }
      for (const [col, asc] of [...order].reverse()) hits = [...hits].sort((a, b) => (asc ? 1 : -1) * cmp(a[col], b[col]))
      hits = hits.slice(from, lim === null ? undefined : from + lim)
      return hits.map(r => ({ ...r }))
    }

    const result = () => {
      let data: Row[]
      try { data = run() } catch (e) { if (e instanceof UniqueViolation) return { data: null, error: e.error }; throw e }
      if (single === "one") return data.length === 1 ? { data: data[0], error: null } : { data: null, error: { message: `expected one row, got ${data.length}` } }
      if (single === "maybe") return { data: data[0] ?? null, error: null }
      return { data, error: null }
    }

    const q: Record<string, unknown> = {
      select: () => q,
      eq: (c: string, v: unknown) => { preds.push(r => r[c] === v); return q },
      neq: (c: string, v: unknown) => { preds.push(r => r[c] != null && r[c] !== v); return q },
      is: (c: string, v: unknown) => { preds.push(r => (v === null ? r[c] == null : r[c] === v)); return q },
      in: (c: string, vs: unknown[]) => { const s = new Set(vs); preds.push(r => s.has(r[c])); return q },
      not: (c: string, op: string, v: unknown) => {
        if (op === "is" && v === null) preds.push(r => r[c] != null)
        else if (op === "in") { const s = new Set(String(v).replace(/^\(|\)$/g, "").split(",")); preds.push(r => !s.has(String(r[c]))) }
        else throw new Error(`memorySupabase: not(${op})`)
        return q
      },
      gte: (c: string, v: unknown) => { preds.push(r => r[c] != null && cmp(r[c], v) >= 0); return q },
      lte: (c: string, v: unknown) => { preds.push(r => r[c] != null && cmp(r[c], v) <= 0); return q },
      gt: (c: string, v: unknown) => { preds.push(r => r[c] != null && cmp(r[c], v) > 0); return q },
      lt: (c: string, v: unknown) => { preds.push(r => r[c] != null && cmp(r[c], v) < 0); return q },
      ilike: (c: string, pattern: string) => { const re = likeRe(pattern); preds.push(r => re.test(String(r[c] ?? ""))); return q },
      or: (s: string) => { const terms = splitTop(s).map(orTerm); preds.push(r => terms.some(t => t(r))); return q },
      order: (c: string, o?: { ascending?: boolean }) => { order.push([c, o?.ascending !== false]); return q },
      limit: (n: number) => { lim = n; return q },
      range: (a: number, b: number) => { from = a; lim = b - a + 1; return q },
      maybeSingle: () => { single = "maybe"; return Promise.resolve(result()) },
      single: () => { single = "one"; return Promise.resolve(result()) },
      insert: (r: Row | Row[]) => { mode = "insert"; payload = Array.isArray(r) ? r : [r]; return q },
      upsert: (r: Row | Row[], o?: { onConflict?: string; ignoreDuplicates?: boolean }) => { mode = "upsert"; payload = Array.isArray(r) ? r : [r]; upsertOpts = o ?? {}; return q },
      update: (p: Row) => { mode = "update"; patch = p; return q },
      delete: () => { mode = "delete"; return q },
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
        try { return Promise.resolve(result()).then(res, rej) } catch (e) { return rej ? rej(e) : Promise.reject(e) }
      },
    }
    return new Proxy(q, {
      get(t, prop) {
        if (typeof prop === "symbol") return undefined
        if (prop in t) return t[prop as string]
        throw new Error(`memorySupabase: unsupported method ${String(prop)} on ${table}`)
      },
    })
  }

  const sb = { from: (t: string) => builder(t) } as unknown as SupabaseClient
  return { sb, tables, writes }
}
