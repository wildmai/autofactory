-- Reverses 0014_run_leases.sql.
drop table if exists "lane_leases";
alter table "runs" drop column if exists "lease_owner";
alter table "runs" drop column if exists "lease_until";
alter table "runs" drop column if exists "kill_requested_at";
