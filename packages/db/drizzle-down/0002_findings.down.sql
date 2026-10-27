-- Reverses 0002_findings.sql. The 'recheck' value stays on act_action (Postgres cannot drop an enum value);
-- 0000_init.down.sql drops the type.
drop table if exists "findings" cascade;
drop type if exists "finding_status";
