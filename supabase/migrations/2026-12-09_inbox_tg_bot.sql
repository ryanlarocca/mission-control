-- Which Telegram bot sent a row's card (2026-12-09): 'helper' = @LRGHelperBot
-- (OPS_BOT_TOKEN), null = the Marketing bot (every card sent before today).
-- The morning brief's open-loop cards and the event-watcher cards moved to the
-- helper bot; a bot can only edit / reply to its own messages, and the two
-- chats number messages separately, so tg_message_id alone is ambiguous.
alter table public.inbox_loops  add column if not exists tg_bot text;
alter table public.inbox_events add column if not exists tg_bot text;
