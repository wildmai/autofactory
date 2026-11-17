-- Reverses 0012_preference_review.sql.
alter table "preferences" drop column if exists "retired_reason";
