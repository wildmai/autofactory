CREATE INDEX "events_work_item_id_id_idx" ON "events" USING btree ("work_item_id","id");--> statement-breakpoint
-- Docs/decisions/0066: the change-size limit is gone. Stored diff_size results stay as history but never block:
-- every reader of a check's `required` (Act, /factory approve) treats them as optional.
UPDATE "checks" SET "detail" = coalesce("detail", '{}'::jsonb) || '{"required": false, "retired": true}'::jsonb WHERE "name" = 'diff_size';
