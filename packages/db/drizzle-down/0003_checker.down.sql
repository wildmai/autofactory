-- Reverses 0003_checker.sql. The 'checker' value stays on run_kind (Postgres cannot drop an enum value);
-- 0000_init.down.sql drops the type.
delete from "findings" where "task_id" is null;
alter table "findings" alter column "task_id" set not null;
