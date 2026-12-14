CREATE INDEX "events_run_type_id_idx" ON "events" USING btree ("run_id","type","id") WHERE run_id is not null;--> statement-breakpoint
CREATE INDEX "judgments_project_created_idx" ON "judgments" USING btree ("project_id","created_at");--> statement-breakpoint
CREATE INDEX "outbox_heads_idx" ON "outbox" USING btree ("project_id","provider","created_at","id") WHERE status in ('pending','failed');--> statement-breakpoint
CREATE INDEX "runs_item_created_idx" ON "runs" USING btree ("work_item_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "tasks_pending_plan_idx" ON "tasks" USING btree ("plan_id") WHERE state = 'pending';--> statement-breakpoint
CREATE INDEX "tracker_links_entity_idx" ON "tracker_links" USING btree ("entity_type","entity_id");