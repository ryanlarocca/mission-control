-- Master owner list: the matcher → master (Ryan 2026-12-07). When a lead row
-- gets tied to a mailed record (leads.mail_record_id set or changed by the
-- auto match, a manual pick on the card, a letter code, a script), the
-- property's current master_list row is marked: lead_id = that lead,
-- talked_to_on = today (Pacific), status warm (hot stays hot). Every other
-- current building of the same owner (same owner name + same full mailing
-- address + zip) goes warm too. Weak links (mailing address / surname only)
-- wait for Ryan's confirmation, like the mailer credit. Only our own columns
-- are written; Dominic's columns never change. A failure never blocks the
-- lead write.
-- Apply with: node scripts/run-migration.mjs supabase/migrations/2026-12-07_master_list_lead_trigger.sql

create or replace function public.master_list_tag_from_lead() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  k text;
  rec record;
  m public.master_list%rowtype;
  today date := (now() at time zone 'America/Los_Angeles')::date;
begin
  if new.mail_record_id is null
     or (tg_op = 'UPDATE' and new.mail_record_id is not distinct from old.mail_record_id)
     or coalesce(new.mail_match_method, '') in ('auto_mail_address', 'auto_surname', 'rejected') then
    return new;
  end if;
  begin
    select county, parcel_number, site_address, site_city into rec from public.mail_records where id = new.mail_record_id;
    if not found then return new; end if;
    k := upper(trim(rec.county)) || ':' || regexp_replace(trim(rec.parcel_number), '\s+', ' ', 'g');
    select * into m from public.master_list where parcel_key = k and is_current limit 1;
    if not found and rec.site_address is not null then
      select * into m from public.master_list
       where is_current and lower(site_address) = lower(trim(rec.site_address)) and lower(site_address_city) = lower(trim(rec.site_city))
       limit 1;
    end if;
    if m.id is null then return new; end if;
    update public.master_list
       set lead_id = new.id, talked_to_on = today,
           status = case when status = 'hot' then 'hot' else 'warm' end, updated_at = now()
     where id = m.id;
    if m.owner_name is not null and m.full_mail_address is not null then
      update public.master_list
         set status = case when status = 'hot' then 'hot' else 'warm' end,
             lead_id = coalesce(lead_id, new.id),
             notes = case when coalesce(notes, '') like '%same owner as ' || coalesce(m.site_address, '') || '%' then notes
                          else coalesce(notes || ' · ', '') || 'same owner as ' || coalesce(m.site_address, 'their other building') end,
             updated_at = now()
       where is_current and id <> m.id
         and owner_name = m.owner_name and full_mail_address = m.full_mail_address
         and coalesce(mail_address_zip, '') = coalesce(m.mail_address_zip, '');
    end if;
  exception when others then
    raise warning 'master_list_tag_from_lead failed for lead %: %', new.id, sqlerrm;
  end;
  return new;
end;
$$;
revoke execute on function public.master_list_tag_from_lead() from public, anon, authenticated;

drop trigger if exists master_list_tag_from_lead on public.leads;
create trigger master_list_tag_from_lead
  after insert or update of mail_record_id on public.leads
  for each row execute function public.master_list_tag_from_lead();
