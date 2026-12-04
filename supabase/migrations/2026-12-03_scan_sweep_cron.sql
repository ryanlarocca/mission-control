-- Cold-feet sweep schedule (letter scan page, 2026-12-03 addendum): calls
-- /api/scan/sweep every minute, the same way mini-watch calls
-- /api/mini/watch (2026-11-06_mini_heartbeat.sql). vercel.json has no crons.
-- The route is idempotent (one cold_feet row per Call tap), so overlapping
-- or repeated calls are harmless. Re-running replaces the job of the same name.
-- Apply AFTER 2026-12-03_scan_events.sql and after the route is deployed.
create extension if not exists pg_net;
create extension if not exists pg_cron;

select cron.schedule(
  'scan-cold-feet',
  '* * * * *',
  $$ select net.http_get(url := 'https://mission-control-three-chi.vercel.app/api/scan/sweep', timeout_milliseconds := 20000) $$
);
