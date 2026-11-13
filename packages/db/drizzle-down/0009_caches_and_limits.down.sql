-- Reverses 0009_caches_and_limits.sql.
drop index if exists "events_task_id_type_idx";
drop table if exists "check_cache" cascade;
drop table if exists "harness_limits" cascade;
