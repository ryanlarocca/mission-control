-- Master owner list (2026-12-07, Ryan's design). ONE list of every owner we
-- buy data on: Dominic's 2026 county pulls, multifamily AND single-family
-- together (told apart by use_code / use_code_description / number_of_units).
--
-- Rules (Ryan 12-7):
--   * Dominic's columns exactly as delivered: all 71, values unaltered (text).
--     Each column's original header is kept as its column comment.
--   * The newest list is absolute. Same parcel in two files → the newer file's
--     row is current (is_current); older rows stay for history, never edited.
--   * 2026 data only — clean start, no pre-2026 lists.
--   * Letters always go to full_mail_address (with the unit), never the property.
--   * Each file loads as its own batch (`source`) and can be backed out with
--     scripts/master-list-load.mjs --remove <source>.
--
-- Our own columns (kept short on purpose):
--   source            which list + date the row came from (the batch tag)
--   mailers_received  letters that actually DROPPED to this property (+1 per
--                     building per drop; seeds/tests don't count)
--   last_mailed       campaign + date of the last drop
--   status, talked_to_on   cold / warm / hot / sold … and the date of the last
--                     real conversation — set when the matcher ties a caller to
--                     this property (one owner, several buildings → all warm)
--   lead_id           the lead card
--   notes             facts the list can't know (a third co-owner, …)
--
-- Service role only: RLS on, no policies. Additive; touches no other table.
-- Apply with: node scripts/run-migration.mjs supabase/migrations/2026-12-07_master_list.sql

create table if not exists public.master_list (
  id                           uuid primary key default gen_random_uuid(),
  source                       text not null,
  list_date                    date not null,
  parcel_key                   text not null,        -- county + parcel number (parcel numbers repeat across counties)
  is_current                   boolean not null default true,
  parcel_number                text,
  owner_name                   text,
  full_site_address            text,
  site_address                 text,
  site_address_city            text,
  site_address_state           text,
  site_address_zip             text,
  county                       text,
  owner_occupied               text,
  full_mail_address            text,
  mail_address                 text,
  mail_address_city            text,
  mail_address_state           text,
  mail_address_zip             text,
  assessed_land_value          text,
  assessed_improve_percent     text,
  use_code                     text,
  use_code_description         text,
  zoning                       text,
  year_built                   text,
  building_area                text,
  number_of_units              text,
  rooms                        text,
  bedrooms                     text,
  bathrooms                    text,
  lot_area_acres               text,
  lot_area_sqft                text,
  number_of_stories            text,
  pool                         text,
  garage_number_of_cars        text,
  number_of_building           text,
  garage_type                  text,
  sale_date                    text,
  sales_price                  text,
  deed_type                    text,
  owner_name2                  text,
  owner1_first_name            text,
  owner1_last_name             text,
  owner2_first_name            text,
  owner2_last_name             text,
  prior_seller1_first_name     text,
  prior_seller1_last_name      text,
  seller1_first_name           text,
  seller1_last_name            text,
  non_dollar_sale_date         text,
  non_dollar_document_number   text,
  tax_delinquent               text,
  tax_delinquent_years         text,
  tax_amount                   text,
  tax_exemption_code           text,
  loan_amount                  text,
  loan_amount_2nd              text,
  loan_type                    text,
  owner_type                   text,
  assessed_improvement_value   text,
  total_assessed_value         text,
  total_market_value           text,
  distressed_status            text,
  prior_sale_date              text,
  prior_sales_price            text,
  prior_buyer1_last_name       text,
  effective_year_built         text,
  air_conditioning             text,
  sales_price_code             text,
  interest_rate                text,
  lender_name                  text,
  mail_address_zip4            text,
  mail_carrier_route           text,
  latitude                     text,
  longitude                    text,
  property_type_group          text,
  mailers_received             integer not null default 0,
  last_mailed                  text,
  status                       text,
  talked_to_on                 date,
  lead_id                      uuid,
  notes                        text,
  created_at                   timestamptz not null default now(),
  updated_at                   timestamptz not null default now()
);

create unique index if not exists master_list_source_parcel on public.master_list (source, parcel_key);
create index if not exists master_list_parcel on public.master_list (parcel_key, list_date desc);
create index if not exists master_list_parcel_current on public.master_list (parcel_key) where is_current;
create index if not exists master_list_lead on public.master_list (lead_id) where lead_id is not null;
create index if not exists master_list_site on public.master_list (lower(site_address), lower(site_address_city));
create index if not exists master_list_mail on public.master_list (lower(full_mail_address), mail_address_zip);

comment on column public.master_list.parcel_number is 'Parcel Number';
comment on column public.master_list.owner_name is 'Owner Name';
comment on column public.master_list.full_site_address is 'Full Site Address';
comment on column public.master_list.site_address is 'Site Address';
comment on column public.master_list.site_address_city is 'Site Address City';
comment on column public.master_list.site_address_state is 'Site Address State';
comment on column public.master_list.site_address_zip is 'Site Address Zip';
comment on column public.master_list.county is 'County';
comment on column public.master_list.owner_occupied is 'Owner Occupied';
comment on column public.master_list.full_mail_address is 'Full Mail Address';
comment on column public.master_list.mail_address is 'Mail Address';
comment on column public.master_list.mail_address_city is 'Mail Address City';
comment on column public.master_list.mail_address_state is 'Mail Address State';
comment on column public.master_list.mail_address_zip is 'Mail Address Zip';
comment on column public.master_list.assessed_land_value is 'Assessed Land Value';
comment on column public.master_list.assessed_improve_percent is 'Assessed Improve Percent';
comment on column public.master_list.use_code is 'Use Code';
comment on column public.master_list.use_code_description is 'Use Code Description';
comment on column public.master_list.zoning is 'Zoning';
comment on column public.master_list.year_built is 'Year Built';
comment on column public.master_list.building_area is 'Building Area';
comment on column public.master_list.number_of_units is 'Number of Units';
comment on column public.master_list.rooms is 'Rooms';
comment on column public.master_list.bedrooms is 'Bedrooms';
comment on column public.master_list.bathrooms is 'Bathrooms';
comment on column public.master_list.lot_area_acres is 'Lot Area Acres';
comment on column public.master_list.lot_area_sqft is 'Lot Area SQFT';
comment on column public.master_list.number_of_stories is 'Number of Stories';
comment on column public.master_list.pool is 'Pool';
comment on column public.master_list.garage_number_of_cars is 'Garage Number of Cars';
comment on column public.master_list.number_of_building is 'Number of Building';
comment on column public.master_list.garage_type is 'Garage Type';
comment on column public.master_list.sale_date is 'Sale Date';
comment on column public.master_list.sales_price is 'Sales Price';
comment on column public.master_list.deed_type is 'Deed Type';
comment on column public.master_list.owner_name2 is 'Owner Name2';
comment on column public.master_list.owner1_first_name is 'Owner1 First Name';
comment on column public.master_list.owner1_last_name is 'Owner1 Last Name';
comment on column public.master_list.owner2_first_name is 'Owner2 First Name';
comment on column public.master_list.owner2_last_name is 'Owner2 Last Name';
comment on column public.master_list.prior_seller1_first_name is 'Prior Seller1 First Name';
comment on column public.master_list.prior_seller1_last_name is 'Prior Seller1 Last Name';
comment on column public.master_list.seller1_first_name is 'Seller1 First Name';
comment on column public.master_list.seller1_last_name is 'Seller1 Last Name';
comment on column public.master_list.non_dollar_sale_date is 'Non$ Sale Date';
comment on column public.master_list.non_dollar_document_number is 'Non$ Document Number';
comment on column public.master_list.tax_delinquent is 'Tax Delinquent';
comment on column public.master_list.tax_delinquent_years is 'Tax Delinquent Year(s)';
comment on column public.master_list.tax_amount is 'Tax Amount';
comment on column public.master_list.tax_exemption_code is 'Tax Exemption Code';
comment on column public.master_list.loan_amount is 'Loan Amount';
comment on column public.master_list.loan_amount_2nd is 'Loan Amount 2nd';
comment on column public.master_list.loan_type is 'Loan Type';
comment on column public.master_list.owner_type is 'Owner Type';
comment on column public.master_list.assessed_improvement_value is 'Assessed Improvement Value';
comment on column public.master_list.total_assessed_value is 'Total Assessed Value';
comment on column public.master_list.total_market_value is 'Total Market Value';
comment on column public.master_list.distressed_status is 'Distressed Status';
comment on column public.master_list.prior_sale_date is 'Prior Sale Date';
comment on column public.master_list.prior_sales_price is 'Prior Sales Price';
comment on column public.master_list.prior_buyer1_last_name is 'Prior Buyer1 Last Name';
comment on column public.master_list.effective_year_built is 'Effective Year Built';
comment on column public.master_list.air_conditioning is 'Air Conditioning';
comment on column public.master_list.sales_price_code is 'Sales Price Code';
comment on column public.master_list.interest_rate is 'Interest Rate';
comment on column public.master_list.lender_name is 'Lender Name';
comment on column public.master_list.mail_address_zip4 is 'Mail Address Zip4';
comment on column public.master_list.mail_carrier_route is 'Mail Carrier Route';
comment on column public.master_list.latitude is 'Latitude';
comment on column public.master_list.longitude is 'Longitude';
comment on column public.master_list.property_type_group is 'Property Type - Group';

create or replace view public.master_list_current with (security_invoker = true) as
  select * from public.master_list where is_current;

-- Newest list wins: per parcel, the row from the latest list_date is current.
-- The loader calls this after every load / removal.
-- TODO when a 2nd pull of the same parcels arrives: carry our own columns
-- (mailers_received, last_mailed, status, talked_to_on, lead_id, notes)
-- forward onto the new current row.
create or replace function public.master_list_refresh_current() returns integer
language sql security definer set search_path = public as $$
  with r as (
    select id, row_number() over (partition by parcel_key order by list_date desc, created_at desc) = 1 as cur
    from public.master_list
  ), u as (
    update public.master_list m set is_current = r.cur, updated_at = now()
    from r where r.id = m.id and m.is_current is distinct from r.cur
    returning 1
  )
  select count(*)::integer from u;
$$;
revoke execute on function public.master_list_refresh_current() from public, anon, authenticated;

alter table public.master_list enable row level security;
