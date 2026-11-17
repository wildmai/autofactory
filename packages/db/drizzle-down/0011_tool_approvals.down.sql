-- Reverses 0011_tool_approvals.sql. The 'deferred' value stays on run_status and 'held' on task_state (Postgres
-- cannot drop an enum value); 0000_init.down.sql drops the types. Held tasks go back to ready.
drop table if exists "tool_approvals" cascade;
update "tasks" set "state" = 'ready' where "state" = 'held';
update "runs" set "status" = 'failed' where "status" = 'deferred';
