#!/usr/bin/env node
/**
 * Master list: fold the 267 Santa Clara APNs the 12-9 fold left for review
 * (piles A + B of marketing-machine/january-2027/data/master-audit-2026-12-09/FOLD_278_PROPOSAL.md).
 * Piles C (4) and D (7) are left as they are.
 *
 * Rule (approved 2026-12-09):
 *   - one current row per APN (master_list_refresh_current picks the row, as in the 12-9 fold);
 *   - owner + mailbox come from the piece with the latest sale: when the kept row is another
 *     piece, its owner / mailing / last-sale columns are copied from that piece;
 *   - units / sq ft / price: from whichever piece has them, when the kept row has none;
 *   - the other pieces become history; our columns (status, lead, notes, talked-to) move to the kept row;
 *   - previous_owner: the county seller of the latest sale, else (pile B) the older leftover owner;
 *   - letters recounted per property.
 * Every changed value is logged in master_list_fold_log under fold_batch 'fold-278-2026-12-10'.
 * Undo: supabase/undo/2026-12-10_master_list_fold_278_undo.sql
 *
 *   node scripts/master-list-fold-278.mjs --plan <fold278_plan.json> --local <pglite dir> --pglite <module path>
 *   node scripts/master-list-fold-278.mjs --plan <fold278_plan.json> --live --expect-letters N [--max-db-mb M]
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
const TAG = "fold-278-2026-12-10"
for (const line of fs.readFileSync(ENV, "utf-8").split(/\r?\n/)) {
  const eq = line.indexOf("="); if (eq < 0 || line.trim().startsWith("#")) continue
  let val = line.slice(eq + 1).trim(); if (/^['"]/.test(val)) val = val.slice(1, -1)
  process.env[line.slice(0, eq).trim()] ??= val
}
let local = null
if (flag("--local")) { const { PGlite } = await import(flag("--pglite")); local = new PGlite(flag("--local")) }
const LIVE = args.includes("--live")
if (!local && !LIVE) throw new Error("refusing: pass --local … to rehearse, or --live to write to the live database")
async function sql(query) {
  if (local) { const res = await local.exec(query); return [...res].reverse().find(r => r.fields?.length)?.rows ?? [] }
  const r = await fetch(`https://api.supabase.com/v1/projects/${process.env.SUPABASE_PROJECT_REF}/database/query`, {
    method: "POST", headers: { Authorization: `Bearer ${process.env.SUPABASE_PAT}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query }),
  })
  const t = await r.text(); if (!r.ok) throw new Error(`${r.status} ${t.slice(0, 2000)}`)
  return JSON.parse(t)
}
const q = s => s == null ? "null" : `'${String(s).replace(/'/g, "''")}'`
const plan = JSON.parse(fs.readFileSync(flag("--plan"), "utf-8"))
if (plan.length !== 267) throw new Error(`plan has ${plan.length} APNs, expected 267`)
const size = async () => local ? "local" : `${Math.round((await sql("select pg_database_size(current_database()) b"))[0].b / 1048576)} MB`
const MAX_MB = Number(flag("--max-db-mb") ?? 0)
if (!local && MAX_MB) { const mb = Math.round((await sql("select pg_database_size(current_database()) b"))[0].b / 1048576); if (mb > MAX_MB) throw new Error(`database ${mb} MB > ${MAX_MB}`) }
const expectLetters = flag("--expect-letters")
console.log(`db before: ${await size()}`)

const BASE = `regexp_replace(btrim(m.parcel_number), '\\s.*$', '')`
const OWNER_COLS = ["owner_name", "owner_name2", "owner1_first_name", "owner1_last_name", "owner2_first_name", "owner2_last_name", "owner_type", "owner_occupied",
  "full_mail_address", "mail_address", "mail_address_city", "mail_address_state", "mail_address_zip", "mail_address_zip4", "mail_carrier_route",
  "sale_date", "sales_price", "deed_type", "seller1_first_name", "seller1_last_name"]
const jb = (alias, cols) => `jsonb_build_object(${cols.map(c => `'${c}', ${alias}.${c}`).join(", ")})`

const body = `
begin;
create temp table _p (base text primary key, pile text, latest_id uuid, leftover_owner text, leftover_sale text) on commit drop;
insert into _p values ${plan.map(p => `(${q(p.base)}, ${q(p.pile)}, ${q(p.latest_id)}::uuid, ${q(p.leftover_owner)}, ${q(p.leftover_sale)})`).join(",\n")};
create temp table _rows on commit drop as
  select m.id, _p.base from public.master_list m join _p on m.county = 'Santa Clara' and ${BASE} = _p.base;
create temp table _b on commit drop as
  select count(*) total, count(*) filter (where is_current) cur, count(distinct lead_id) leads,
         (select count(*) from public.master_list m join _rows r on r.id = m.id where m.is_current) plan_cur
    from public.master_list;

do $pre$ declare v bigint; begin
  select count(*) into v from _p join public.master_list m on m.id = _p.latest_id
   where m.is_current and m.county = 'Santa Clara' and ${BASE} = _p.base;
  if v <> 267 then raise exception 'only % of 267 latest-sale pieces are current in their APN', v; end if;
  select count(*) into v from (select base from _rows r join public.master_list m on m.id = r.id where m.is_current group by 1 having count(*) < 2) x;
  if v > 0 then raise exception '% planned APNs no longer have several current pieces', v; end if;
end $pre$;

-- 1. the pieces of each APN share one property_key (logged)
insert into public.master_list_fold_log (fold_batch, row_id, action, before)
  select '${TAG}', m.id, 'property-key', jsonb_build_object('property_key', m.property_key)
    from public.master_list m join _rows r on r.id = m.id where m.property_key is distinct from 'SANTA CLARA:' || r.base;
update public.master_list m set property_key = 'SANTA CLARA:' || r.base
  from _rows r where r.id = m.id and m.property_key is distinct from 'SANTA CLARA:' || r.base;

-- 2. one current row per property; our columns move onto it (logged 'kept' / 'moved-from')
select public.master_list_refresh_current('${TAG}');

create temp table _k on commit drop as
  select m.id kept_id, _p.* from public.master_list m join _p on m.property_key = 'SANTA CLARA:' || _p.base and m.is_current;

-- 3. owner + mailbox (+ last sale) from the piece with the latest sale (logged)
insert into public.master_list_fold_log (fold_batch, row_id, action, before)
  select '${TAG}', k.id, 'owner-from-latest-sale', ${jb("k", OWNER_COLS)}
    from public.master_list k join _k on _k.kept_id = k.id where _k.kept_id <> _k.latest_id;
update public.master_list k set ${OWNER_COLS.map(c => c === "sales_price" ? `sales_price = coalesce(l.sales_price, k.sales_price)` : `${c} = l.${c}`).join(", ")}, updated_at = now()
  from _k join public.master_list l on l.id = _k.latest_id
 where k.id = _k.kept_id and _k.kept_id <> _k.latest_id;

-- 4. units / sq ft / price from whichever piece has them (logged)
create temp table _facts on commit drop as
  select _k.kept_id,
         (array_agg(o.number_of_units order by o.list_date desc) filter (where o.number_of_units is not null))[1] units,
         (array_agg(o.building_area order by o.list_date desc) filter (where o.building_area is not null))[1] area,
         (array_agg(o.sales_price order by o.list_date desc) filter (where o.sales_price is not null))[1] price
    from _k join public.master_list o on o.property_key = 'SANTA CLARA:' || _k.base and o.list_date = (select list_date from public.master_list where id = _k.kept_id)
   group by 1;
insert into public.master_list_fold_log (fold_batch, row_id, action, before)
  select '${TAG}', k.id, 'facts-copied', ${jb("k", ["number_of_units", "building_area", "sales_price"])}
    from public.master_list k join _facts f on f.kept_id = k.id
   where (k.number_of_units is null and f.units is not null) or (k.building_area is null and f.area is not null) or (k.sales_price is null and f.price is not null);
update public.master_list k set number_of_units = coalesce(k.number_of_units, f.units), building_area = coalesce(k.building_area, f.area),
       sales_price = coalesce(k.sales_price, f.price), updated_at = now()
  from _facts f where f.kept_id = k.id
   and ((k.number_of_units is null and f.units is not null) or (k.building_area is null and f.area is not null) or (k.sales_price is null and f.price is not null));

-- 5. previous owner (logged). When the owner was copied from the latest-sale piece: its county
--    seller if it has one; an existing previous owner that is the owner himself is cleared;
--    otherwise the existing one stays. Still empty → the older leftover owner (pile B).
create temp table _po on commit drop as
  select k.id, case
      when _k.kept_id <> _k.latest_id and nullif(btrim(k.seller1_last_name), '') is not null
           and not public.master_owner_same(k.owner_name, concat_ws(' ', k.seller1_first_name, k.seller1_last_name))
        then jsonb_build_object('o', btrim(concat_ws(' ', btrim(k.seller1_first_name), btrim(k.seller1_last_name))), 'd', k.sale_date, 's', 'county: seller in the last sale')
      when _k.kept_id <> _k.latest_id and k.previous_owner is not null and public.master_owner_same(k.owner_name, k.previous_owner)
        then jsonb_build_object('o', null, 'd', null, 's', null)
      when k.previous_owner is null and _k.leftover_owner is not null and not public.master_owner_same(k.owner_name, _k.leftover_owner)
        then jsonb_build_object('o', _k.leftover_owner, 'd', k.sale_date, 's', 'older piece of the same parcel (sold ' || coalesce(_k.leftover_sale, '?') || ')')
    end v
    from public.master_list k join _k on _k.kept_id = k.id;
delete from _po where v is null;
insert into public.master_list_fold_log (fold_batch, row_id, action, before)
  select '${TAG}', k.id, 'previous-owner', ${jb("k", ["previous_owner", "previous_owner_date", "previous_owner_source"])}
    from public.master_list k join _po on _po.id = k.id
   where k.previous_owner is distinct from _po.v->>'o' or k.previous_owner_source is distinct from _po.v->>'s';
update public.master_list k set previous_owner = _po.v->>'o', previous_owner_date = _po.v->>'d', previous_owner_source = _po.v->>'s', updated_at = now()
  from _po where _po.id = k.id and (k.previous_owner is distinct from _po.v->>'o' or k.previous_owner_source is distinct from _po.v->>'s');

-- 6. letters per property
select public.master_list_recount_letters();

do $chk$ declare v bigint; b record; begin
  select * into b from _b;
  select count(*) into v from public.master_list; if v <> b.total then raise exception 'row count changed: % → %', b.total, v; end if;
  select count(*) into v from public.master_list where is_current;
  if v <> b.cur - (b.plan_cur - 267) then raise exception 'current rows % <> expected %', v, b.cur - (b.plan_cur - 267); end if;
  select count(*) into v from _k; if v <> 267 then raise exception '% kept rows, expected 267', v; end if;
  select count(*) into v from (select property_key from public.master_list where is_current group by 1 having count(*) > 1) x;
  if v > 0 then raise exception '% properties have more than one current row', v; end if;
  select count(*) into v from public.master_list_fold_log l join public.master_list m on m.id = l.row_id
   where l.fold_batch = '${TAG}' and not exists (select 1 from _rows r where r.id = m.id);
  if v > 0 then raise exception 'the fold touched % rows outside the 267 APNs', v; end if;
  select count(*) into v from public.master_list where not is_current and (lead_id is not null or status is not null or talked_to_on is not null or mailers_received <> 0);
  if v > 0 then raise exception '% history rows still hold our columns', v; end if;
  select count(distinct lead_id) into v from public.master_list; if v <> b.leads then raise exception 'leads % → %', b.leads, v; end if;
  ${expectLetters ? `select coalesce(sum(mailers_received), 0) into v from public.master_list where is_current; if v <> ${Number(expectLetters)} then raise exception 'letters % <> ${Number(expectLetters)}', v; end if;` : ""}
end $chk$;
commit;`
fs.writeFileSync(path.join(path.dirname(flag("--plan")), `fold278_${local ? "local" : "live"}.sql`), body)
await sql(body)
console.log("fold-278: committed")
console.table(await sql(`select action, count(*)::int n from public.master_list_fold_log where fold_batch = '${TAG}' group by 1 order by 1`))
console.table(await sql(`select count(*)::int total, count(*) filter (where is_current)::int cur, count(*) filter (where lead_id is not null)::int lead_rows,
  count(distinct lead_id)::int leads, coalesce(sum(mailers_received), 0)::int letters, count(*) filter (where is_current and previous_owner is not null)::int prev_owner
  from public.master_list`))
console.log(`db after: ${await size()}`)
