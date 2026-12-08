-- Lock the final January 2027 warm / VIP list (Ryan, 2026-12-07 8:49 PM:
-- "these 85 are the final warm / VIP list, please lock it in").
-- A locked row's pick can't change by accident (helper re-run, re-sort):
-- the trigger refuses it. To change one on Ryan's say-so, clear locked_at in
-- the same update (locked_at = null) and re-lock after.
alter table public.warm_owner_conv_review add column if not exists locked_at timestamptz;
alter table public.warm_owner_conv_review add column if not exists locked_note text;

create or replace function public.warm_owner_conv_review_guard_lock() returns trigger
language plpgsql set search_path = public as $$
begin
  if old.locked_at is not null and new.locked_at is not null
     and (new.pick is distinct from old.pick or new.unsure is distinct from old.unsure) then
    raise exception 'warm_owner_conv_review #% is locked (final January list); clear locked_at on Ryan''s say-so to change it', old.num;
  end if;
  return new;
end $$;
drop trigger if exists warm_owner_conv_review_lock on public.warm_owner_conv_review;
create trigger warm_owner_conv_review_lock before update on public.warm_owner_conv_review
  for each row execute function public.warm_owner_conv_review_guard_lock();

update public.warm_owner_conv_review
   set locked_at = now(), locked_note = 'Final January 2027 warm/VIP list — Ryan 2026-12-07 8:49 PM'
 where pick in ('vip', 'warm') and not unsure and locked_at is null;
