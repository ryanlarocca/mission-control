#!/usr/bin/env node
/**
 * Master list → one current row per property (Ryan 2026-12-09).
 * See supabase/migrations/2026-12-09_master_list_one_row_per_property.sql.
 *
 *   node scripts/master-list-fold.mjs --plan <dir>                  dry run: fold plan + review CSV (no writes)
 *   node scripts/master-list-fold.mjs --migrate [--schema S]        apply the migration (default schema public)
 *   node scripts/master-list-fold.mjs --apply <dir> [--schema S]    run the one-time fold from <dir>/fold_plan.json
 *
 * The fold, in one transaction (any failed check rolls the whole thing back):
 *   1. property_key on every row: Santa Clara pieces of one APN share the base
 *      APN, except APNs whose pieces have different owners / mailing addresses
 *      (fold_review.csv: left as they are for Ryan).
 *   2. The 13 hand-added warm rows that are already Dominic parcels join that
 *      parcel's property.
 *   3. master_list_refresh_current('fold-2026-12-09'): one current row per
 *      property; our columns move onto it (logged in master_list_fold_log).
 *   4. Ryan's locked warm list (FINAL_LOCKED_2026-12-08.csv) sets the status
 *      on those 13 kept rows.
 *   5. previous_owner: older pull where the owner changed, else Dominic's Seller1.
 *   6. Letters recounted per property. 7. Checks.
 * Undo: supabase/undo/2026-12-09_master_list_fold_undo.sql
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(__dirname, "..")
const PROJECTS = REPO.slice(0, REPO.lastIndexOf("/mission-control"))
const ENV = fs.existsSync(path.join(REPO, ".env.local")) ? path.join(REPO, ".env.local") : path.join(PROJECTS, "mission-control/.env.local")
const args = process.argv.slice(2)
const flag = n => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null }
const SCHEMA = flag("--schema") ?? "public"
if (!/^[a-z_]+$/.test(SCHEMA)) throw new Error("bad schema")
const TAG = "fold-2026-12-09"

for (const line of fs.readFileSync(ENV, "utf-8").split(/\r?\n/)) {
  const eq = line.indexOf("="); if (eq < 0 || line.trim().startsWith("#")) continue
  let val = line.slice(eq + 1).trim(); if (/^['"]/.test(val)) val = val.slice(1, -1)
  process.env[line.slice(0, eq).trim()] ??= val
}
// --local <dir> --pglite <path to @electric-sql/pglite>: rehearse on a local
// Postgres (PGlite) instead of the live database.
let local = null
if (flag("--local")) {
  const { PGlite } = await import(flag("--pglite"))
  local = new PGlite(flag("--local"))
}
// Writing to the live database needs --live on the command line.
const LIVE = args.includes("--live")
export async function sql(query) {
  if (!local && !LIVE && (args.includes("--migrate") || args.includes("--apply"))) throw new Error("refusing: pass --local … to rehearse, or --live to write to the live database")
  if (local) { const res = await local.exec(query); return [...res].reverse().find(r => r.fields?.length)?.rows ?? [] }
  return remoteSql(query)
}
async function remoteSql(query) {
  const r = await fetch(`https://api.supabase.com/v1/projects/${process.env.SUPABASE_PROJECT_REF}/database/query`, {
    method: "POST", headers: { Authorization: `Bearer ${process.env.SUPABASE_PAT}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query }),
  })
  const t = await r.text(); if (!r.ok) throw new Error(`${r.status} ${t.slice(0, 2000)}`)
  return JSON.parse(t)
}
const q = s => `'${String(s).replace(/'/g, "''")}'`

// ── owner / mailing comparison (plan only) ────────────────────────────────
const STOP = new Set("TRUST TR TRS TRE TRUSTEE TRUSTEES LLC INC LP LTD CO CORP COMPANY FAMILY LIVING REVOCABLE REV IRREVOCABLE IRREV ET AL ETAL THE OF AND JR SR II III IV EST ESTATE DATED DTD SURVIVORS SURVIVOR SURVIVING SEPARATE PROPERTY EXEMPT NON PARTNERSHIP LIMITED PARTNERS CREDIT SHELTER BYPASS MARITAL DECEDENTS DECEDENT INITIALLY CREATED AGREEMENT DECLARATION HOLDINGS INVESTMENTS PROPERTIES REAL INVESTMENT GROUP ENR ENTERPRISES ASSOCIATES APARTMENTS APTS MANAGEMENT RESIDUARY ADMINISTRATIVE QUALIFIED PERSONAL RESIDENCE QPRT ORIGINAL TENANTS COMMON JT JOINT TEN".split(" "))
const toks = n => new Set(String(n ?? "").toUpperCase().replace(/[^A-Z0-9 ]/g, " ").split(/\s+/).filter(t => t.length >= 3 && !STOP.has(t) && !/^\d+$/.test(t)))
const near = (a, b) => {
  if (a === b) return true
  if (Math.abs(a.length - b.length) > 1 || a.length < 5) return false
  let i = 0, j = 0, e = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue }
    if (++e > 1) return false
    if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++ }
  }
  return e + (a.length - i) + (b.length - j) <= 1
}
const sameOwner = (x, y) => {
  const A = toks(x), B = toks(y)
  if (!A.size || !B.size) return String(x ?? "").trim().toUpperCase() === String(y ?? "").trim().toUpperCase()
  for (const a of A) for (const b of B) if (near(a, b)) return true
  return false
}
const SUF = { AVENUE: "AVE", STREET: "ST", DRIVE: "DR", ROAD: "RD", BOULEVARD: "BLVD", LANE: "LN", COURT: "CT", PLACE: "PL", CIRCLE: "CIR", TERRACE: "TER", PARKWAY: "PKWY", HIGHWAY: "HWY", SUITE: "STE", APARTMENT: "APT", NORTH: "N", SOUTH: "S", EAST: "E", WEST: "W" }
const nMail = (a, z) => a ? String(a).toUpperCase().replace(/[.,]/g, " ").replace(/#/g, " UNIT ").split(/\s+/).filter(Boolean).map(w => SUF[w] ?? w).join(" ").replace(/\b(APT|STE|UNIT)\b/g, "UNIT").replace(/^P ?O BOX/, "PO BOX") + "|" + String(z ?? "").slice(0, 5) : null
const base = r => r.parcel_number.replace(/\s.*$/, "")
const dataBearing = r => r.number_of_units != null || r.sales_price != null || r.building_area != null
const sufRank = r => !/\s/.test(r.parcel_number ?? "") || /\s+01$/.test(r.parcel_number) ? 1 : 0
// Same order as master_list_refresh_current().
const order = (a, b) => (a.source.startsWith("added-") - b.source.startsWith("added-")) || b.list_date.localeCompare(a.list_date)
  || (dataBearing(b) - dataBearing(a)) || (sufRank(b) - sufRank(a))
  || (String(a.parcel_number) < String(b.parcel_number) ? -1 : String(a.parcel_number) > String(b.parcel_number) ? 1 : 0)
  || b.created_at.localeCompare(a.created_at)

const MIGRATION = fs.readFileSync(path.join(REPO, "supabase/migrations/2026-12-09_master_list_one_row_per_property.sql"), "utf-8").replaceAll("__S__", SCHEMA)
if (args.includes("--migrate")) {
  const body = MIGRATION.split("-- @@TAG_FN@@")[0]
  await sql(`begin;\n${body}\ncommit;`)
  console.log(`migration applied to schema ${SCHEMA}`)
  process.exit(0)
}

if (flag("--plan")) {
  const DIR = flag("--plan"); fs.mkdirSync(DIR, { recursive: true })
  const rows = []
  for (let from = 0; ; from += 20000) {
    const page = await sql(`select id, source, list_date::text, parcel_key, parcel_number, county, owner_name, full_mail_address, mail_address_zip,
      site_address, site_address_city, number_of_units, sales_price, building_area, created_at::text, status, lead_id, notes
      from ${SCHEMA}.master_list where is_current order by id limit 20000 offset ${from}`)
    rows.push(...page); if (page.length < 20000) break
  }
  const groups = new Map()
  for (const r of rows) if (r.county === "Santa Clara" && r.parcel_number) {
    const k = "SANTA CLARA:" + base(r); (groups.get(k) ?? groups.set(k, []).get(k)).push(r)
  }
  const fold = [], review = []
  for (const [key, g] of groups) {
    if (g.length < 2) continue
    g.sort(order); const keep = g[0]
    const reasons = []
    if (new Set(g.map(r => nMail(r.full_mail_address, r.mail_address_zip)).filter(Boolean)).size > 1) reasons.push("mailing differs")
    if (g.some(r => r !== keep && !sameOwner(keep.owner_name, r.owner_name))) reasons.push("owner differs")
    ;(reasons.length ? review : fold).push({ key, keep: keep.id, pieces: g, reasons })
  }
  // Hand-added warm rows that are already a Dominic parcel (same street number + street word + city, same owner).
  const locked = fs.readFileSync(path.join(PROJECTS, "marketing-machine/january-2027/data/conv-review-2026-12-07/FINAL_LOCKED_2026-12-08.csv"), "utf-8")
  const lockedRows = locked.split("\n").slice(1).filter(Boolean).map(l => l.match(/("([^"]|"")*"|[^,]*)(,|$)/g).map(x => x.replace(/,$/, "").replace(/^"|"$/g, "").replace(/""/g, '"')))
  const lockedByNum = new Map(lockedRows.map(c => [c[0], { tier: c[1], name: c[2], property: c[3] }]))
  const added = rows.filter(r => r.source.startsWith("added-"))
  const dom = rows.filter(r => !r.source.startsWith("added-"))
  const byNum = new Map()
  for (const r of dom) { const n = (r.site_address ?? "").match(/^(\d+)\s/)?.[1]; if (n) (byNum.get(n) ?? byNum.set(n, []).get(n)).push(r) }
  const merges = []
  for (const a of added) {
    const num = a.site_address?.match(/^(\d+)/)?.[1]; const word = a.site_address?.match(/^[\d-]+\s+(?:[NSEW]\s+)?(\w+)/)?.[1]?.toLowerCase()
    if (!num || !word) continue
    const hits = (byNum.get(num) ?? []).filter(m => m.site_address.toLowerCase().includes(" " + word)
      && (!a.site_address_city || m.site_address_city?.toLowerCase() === a.site_address_city.toLowerCase())
      && sameOwner(a.owner_name, m.owner_name) && nMail(a.full_mail_address, "") === nMail(m.full_mail_address, ""))
    if (hits.length !== 1) continue
    const m = hits[0]; const wnum = a.notes?.match(/warm list #?(\d+)/)?.[1]; const L = wnum ? lockedByNum.get(wnum) : null
    const lockedStatus = L ? (L.tier === "VIP" ? "vip" : "warm") : null
    const rank = s => ({ sold: 7, hot: 6, vip: 5, warm: 4, cut: 3, cold: 2, hold: 1 })[s] ?? 0
    const kept = lockedStatus ?? (rank(a.status) >= rank(m.status) ? a.status : m.status)
    merges.push({ added_id: a.id, dominic_id: m.id, address: `${m.site_address}, ${m.site_address_city}`, owner: m.owner_name?.trim(), warm_num: wnum,
      locked: L ? `${L.tier} #${wnum} ${L.name}` : "not on the locked list", added_status: a.status, dominic_status: m.status, kept_status: kept })
  }
  const pieceKey = new Map(); for (const f of fold) for (const p of f.pieces) pieceKey.set(p.id, f.key)
  for (const mg of merges) mg.dominic_property_key = pieceKey.get(mg.dominic_id) ?? rows.find(r => r.id === mg.dominic_id).parcel_key
  fs.writeFileSync(path.join(DIR, "fold_plan.json"), JSON.stringify({
    review_keys: review.map(r => r.key), keeps: [...fold.map(f => f.keep), ...merges.map(m => m.dominic_id)], merges,
    counts: { current_before: rows.length, groups: fold.length + review.length, fold_groups: fold.length, fold_rows: fold.reduce((n, f) => n + f.pieces.length, 0), review_groups: review.length, review_rows: review.reduce((n, f) => n + f.pieces.length, 0), merges: merges.length },
  }, null, 1))
  const esc = v => v == null ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v)
  fs.writeFileSync(path.join(DIR, "fold_review.csv"), ["base_apn,reason,pieces,piece_apn,site_address,city,owner_name,full_mail_address,mail_zip,status,lead_linked",
    ...review.flatMap(r => r.pieces.map(p => [r.key.replace("SANTA CLARA:", ""), r.reasons.join(" + "), r.pieces.length, p.parcel_number, p.site_address, p.site_address_city, p.owner_name?.trim(), p.full_mail_address, p.mail_address_zip, p.status, p.lead_id ? "yes" : ""].map(esc).join(",")))].join("\n") + "\n")
  console.log(JSON.parse(fs.readFileSync(path.join(DIR, "fold_plan.json"))).counts)
  const rc = {}; for (const r of review) rc[r.reasons.join(" + ")] = (rc[r.reasons.join(" + ")] ?? 0) + 1
  console.log("review by reason:", rc); console.table(merges.map(({ added_id, dominic_id, dominic_property_key, ...m }) => m))
  process.exit(0)
}

if (flag("--apply")) {
  // Live-safe: small batches, disk checked between them; only phase "fold" is
  // one transaction (it touches ~20k rows). Every changed our-column value is
  // logged in master_list_fold_log (undo: supabase/undo/2026-12-09_master_list_fold_undo.sql).
  const DIR = flag("--apply"), S = SCHEMA, BATCH = Number(flag("--batch") ?? 5000)
  const phases = (flag("--phase") ?? "keys,fold,prevowner,verify").split(",")
  const plan = JSON.parse(fs.readFileSync(path.join(DIR, "fold_plan.json"), "utf-8"))
  const expectLetters = flag("--expect-letters")
  const reviewArr = `array[${plan.review_keys.map(q).join(",")}]::text[]`
  const keepsArr = `array[${plan.keeps.map(q).join(",")}]::uuid[]`
  const mergeVals = plan.merges.map(m => `(${q(m.added_id)}::uuid, ${q(m.dominic_id)}::uuid, ${m.kept_status ? q(m.kept_status) : "null"})`).join(",\n")
  const size = async () => local ? "local" : `${Math.round((await sql("select pg_database_size(current_database()) b"))[0].b / 1048576)} MB`
  const MAX_MB = Number(flag("--max-db-mb") ?? 0)
  const guard = async () => { if (local || !MAX_MB) return; const mb = Math.round((await sql("select pg_database_size(current_database()) b"))[0].b / 1048576); if (mb > MAX_MB) throw new Error(`database ${mb} MB > --max-db-mb ${MAX_MB}: stopping`) }
  const t0 = Date.now(), log = m => console.log(`[${((Date.now() - t0) / 1000).toFixed(0)}s] ${m}`)
  log(`start, db ${await size()}`)

  if (phases.includes("keys")) {
    // property_key + match keys on every row, in id order, BATCH rows per statement.
    const PK = `case when county = 'Santa Clara' and parcel_number is not null
         and not ('SANTA CLARA:' || regexp_replace(btrim(parcel_number), '\\s.*$', '') = any(${reviewArr}))
      then 'SANTA CLARA:' || regexp_replace(btrim(parcel_number), '\\s.*$', '') else parcel_key end`
    for (let n = 0; ; ) {
      const r = await sql(`with b as (select id from ${S}.master_list where property_key is null order by id limit ${BATCH}),
        u as (update ${S}.master_list m set property_key = ${PK},
          owner_match_key = nullif(upper(regexp_replace(btrim(coalesce(owner_name, '')), '\\s+', ' ', 'g')), ''),
          mail_match_key = case when nullif(btrim(full_mail_address), '') is null then null
            else upper(regexp_replace(btrim(full_mail_address), '\\s+', ' ', 'g')) || '|' || coalesce(left(btrim(mail_address_zip), 5), '') end
          from b where m.id = b.id returning 1)
        select count(*)::int n from u`)
      n += r[0].n; if (!r[0].n) { log(`keys: ${n} rows`); break }
      if (n % (BATCH * 5) === 0) { log(`keys: ${n} rows, db ${await size()}`); await guard() }
    }
  }

  if (phases.includes("fold")) {
    const tagFn = MIGRATION.split("-- @@TAG_FN@@")[1]
    const body = `
begin;
create temp table _fold_before on commit drop as
  select count(*) as total, count(*) filter (where is_current) as cur from ${S}.master_list;
${plan.merges.length ? `create temp table _merges (added_id uuid, dominic_id uuid, kept_status text) on commit drop;
insert into _merges values ${mergeVals};
-- hand-added rows join the Dominic parcel's property
update ${S}.master_list a set property_key = d.property_key from _merges mg join ${S}.master_list d on d.id = mg.dominic_id where a.id = mg.added_id;` : ""}
-- one current row per property; our columns move onto it (logged)
select ${S}.master_list_refresh_current('${TAG}');
${plan.merges.length ? `-- Ryan's locked warm list sets the status on the merged rows
insert into ${S}.master_list_fold_log (fold_batch, row_id, action, before)
  select '${TAG}', m.id, 'locked-status', jsonb_build_object('status', m.status) from ${S}.master_list m join _merges mg on mg.dominic_id = m.id
   where m.status is distinct from mg.kept_status;
update ${S}.master_list m set status = mg.kept_status, updated_at = now() from _merges mg where m.id = mg.dominic_id and m.status is distinct from mg.kept_status;` : ""}
-- letters per property
select ${S}.master_list_recount_letters();
-- the matcher finds the property through any piece
${tagFn}
do $chk$
declare v bigint; b record;
begin
  select * into b from _fold_before;
  select count(*) into v from ${S}.master_list; if v <> b.total then raise exception 'row count changed: % → %', b.total, v; end if;
  select count(*) into v from ${S}.master_list where property_key is null; if v > 0 then raise exception '% rows without property_key', v; end if;
  select count(*) into v from (select property_key from ${S}.master_list where is_current group by 1 having count(*) > 1) x;
  if v > 0 then raise exception '% properties have more than one current row', v; end if;
  select count(*) into v from (select property_key from ${S}.master_list group by 1 having not bool_or(is_current)) x;
  if v > 0 then raise exception '% properties have no current row', v; end if;
  select count(*) into v from unnest(${keepsArr}) k where not exists (select 1 from ${S}.master_list m where m.id = k and m.is_current);
  if v > 0 then raise exception '% planned kept rows are not current', v; end if;
  select count(*) into v from ${S}.master_list where not is_current and (lead_id is not null or status is not null or talked_to_on is not null or mailers_received <> 0);
  if v > 0 then raise exception '% history rows still hold our columns', v; end if;
  ${expectLetters ? `select coalesce(sum(mailers_received), 0) into v from ${S}.master_list where is_current; if v <> ${Number(expectLetters)} then raise exception 'letters % <> ${Number(expectLetters)}', v; end if;` : ""}
end $chk$;
commit;`
    fs.writeFileSync(path.join(DIR, `fold_${local ? "local" : S}.sql`), body)
    await guard()
    await sql(body)
    log(`fold: committed, db ${await size()}`)
  }

  if (phases.includes("prevowner")) {
    // previous owner: older pull where the owner changed, else Dominic's Seller1. New column only.
    const ids = (await sql(`select id from ${S}.master_list where is_current and previous_owner is null order by id`)).map(r => r.id)
    let n1 = 0, n2 = 0
    for (let i = 0; i < ids.length; i += BATCH) {
      const lo = ids[i], hi = ids[Math.min(i + BATCH, ids.length) - 1]
      const r = await sql(`with h as (
          select distinct on (c.id) c.id, o.owner_name, o.sale_date
            from ${S}.master_list c join ${S}.master_list o on o.property_key = c.property_key and not o.is_current and o.list_date < c.list_date
           where c.is_current and c.previous_owner is null and c.id between '${lo}' and '${hi}'
           order by c.id, o.list_date desc, o.created_at desc
        ), a as (
          update ${S}.master_list c set previous_owner = btrim(h.owner_name),
                 previous_owner_date = case when c.sale_date is distinct from h.sale_date then c.sale_date end,
                 previous_owner_source = 'older pull'
            from h where c.id = h.id and not ${S}.master_owner_same(c.owner_name, h.owner_name) returning c.id
        ), s as (
          update ${S}.master_list c set previous_owner = btrim(concat_ws(' ', btrim(c.seller1_first_name), btrim(c.seller1_last_name))),
                 previous_owner_date = c.sale_date, previous_owner_source = 'county: seller in the last sale'
           where c.is_current and c.previous_owner is null and c.id between '${lo}' and '${hi}'
             and nullif(btrim(c.seller1_last_name), '') is not null
             and not exists (select 1 from a where a.id = c.id)
             and not ${S}.master_owner_same(c.owner_name, concat_ws(' ', c.seller1_first_name, c.seller1_last_name))
          returning 1
        ) select (select count(*) from a)::int a, (select count(*) from s)::int s`)
      n1 += r[0].a; n2 += r[0].s
      if ((i / BATCH) % 5 === 4) { log(`prevowner: ${i + BATCH}/${ids.length}, db ${await size()}`); await guard() }
    }
    log(`prevowner: ${n1} from an older pull, ${n2} from the county seller`)
  }

  if (phases.includes("verify")) {
    console.table(await sql(`select count(*)::int total, count(*) filter (where is_current)::int cur, count(*) filter (where not is_current)::int history,
      count(*) filter (where lead_id is not null)::int lead_rows, count(distinct lead_id)::int leads, coalesce(sum(mailers_received), 0)::int letters,
      count(*) filter (where is_current and full_mail_address is null and mail_address is null)::int cur_no_mail,
      count(*) filter (where is_current and previous_owner is not null)::int prev_owner,
      count(*) filter (where is_current and other_addresses is not null)::int with_other_addr from ${S}.master_list`))
    log(`db ${await size()}`)
  }
}
