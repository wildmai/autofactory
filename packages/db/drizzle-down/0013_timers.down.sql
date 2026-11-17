-- Reverses 0013_timers.sql. The 'waiting' value stays on task_state (Postgres cannot drop an enum value);
-- 0000_init.down.sql drops the type. Waiting tasks go back to ready.
drop table if exists "timers" cascade;
update "tasks" set "state" = 'ready' where "state" = 'waiting';
