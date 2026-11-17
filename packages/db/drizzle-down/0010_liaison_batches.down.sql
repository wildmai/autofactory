-- Reverses 0010_liaison_batches.sql.
alter table "channel_messages" drop column if exists "liaison";
