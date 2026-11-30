-- Deal tracker (2026-11-30, briefs/BRIEF_deal-tracker-build_2026-11-30.md).
-- Property deals that agents, wholesalers and personal contacts bring the owner,
-- tracked from the moment HE makes a move. Never mailer / website leads and
-- never a `leads` row. Written by app/api/deal-tracker, the campaign-bot
-- webhook (lib/dealTrackerTelegram) and the Mac mini watcher
-- (scripts/deal-tracker). RLS on, no policies: service role only.
--   state      your_move | their_move | paused | passed | dead | contract
--   channel    cell | cell_group | email | line  (where the thread lives = where a nudge goes)
--   clock_at   when the current state began (their_move: his last real message)
--   nudge_stage 0 none · 1 day-3 card posted · 2 day-7 · 3 day-14 (last)
create table if not exists tracked_deals (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  address text not null,
  street_key text,
  relationship_id uuid references relationships(id) on delete set null,
  contact_name text not null,
  contact_phone text,
  contact_email text,
  channel text not null,
  chat_key text,
  chat_guid text,
  gmail_thread_id text,
  mailbox text,
  twilio_line text,
  ask_price numeric,
  my_price numeric,
  price_note text,
  state text not null,
  clock_at timestamptz not null,
  last_msg_at timestamptz,
  last_msg_from text,
  last_msg_text text,
  watch_through timestamptz not null default now(),
  nudge_stage integer not null default 0,
  next_nudge_on date,
  nudge_draft text,
  card_message_id bigint,
  card_kind text,
  reply_card_at timestamptz,
  owed_reminded_on date,
  call_hold_until date,
  paused_until date,
  passed_at timestamptz,
  passed_price numeric,
  closed_reason text,
  notes text,
  source text not null default 'manual',
  -- Double-tap guard for ✅ Send nudge (lib/dealTrackerSend): set by a
  -- conditional update before a send, cleared after. Not in the brief's
  -- column list; the brief names it as the suggested guard.
  sending_at timestamptz
);
alter table tracked_deals enable row level security;

do $$ begin
  alter table tracked_deals add constraint tracked_deals_channel_check check (channel in ('cell', 'cell_group', 'email', 'line'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table tracked_deals add constraint tracked_deals_state_check check (state in ('your_move', 'their_move', 'paused', 'passed', 'dead', 'contract'));
exception when duplicate_object then null; end $$;
do $$ begin
  alter table tracked_deals add constraint tracked_deals_last_msg_from_check check (last_msg_from in ('ryan', 'them'));
exception when duplicate_object then null; end $$;

create index if not exists tracked_deals_state_idx on tracked_deals (state);
create index if not exists tracked_deals_street_key_idx on tracked_deals (street_key);
create index if not exists tracked_deals_relationship_idx on tracked_deals (relationship_id);
-- Typed replies to a card look the deal up by its Telegram message id.
create index if not exists tracked_deals_card_message_idx on tracked_deals (card_message_id) where card_message_id is not null;

-- Everything that happened to a deal.
--   kind   created · inbound · outbound · nudge_card · reply_card · owed_card · nudge_sent ·
--          send_failed · pause · unpause · auto_pause · pass · call_hold · draft_edit · edit · dead · contract
--   actor  ryan | system | code
create table if not exists tracked_deal_events (
  id uuid primary key default gen_random_uuid(),
  deal_id uuid references tracked_deals(id) on delete cascade,
  at timestamptz not null default now(),
  kind text not null,
  actor text not null default 'system',
  detail jsonb not null default '{}'::jsonb
);
alter table tracked_deal_events enable row level security;

do $$ begin
  alter table tracked_deal_events add constraint tracked_deal_events_actor_check check (actor in ('ryan', 'system', 'code'));
exception when duplicate_object then null; end $$;

create index if not exists tracked_deal_events_deal_idx on tracked_deal_events (deal_id, at desc);
