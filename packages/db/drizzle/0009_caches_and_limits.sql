CREATE TABLE "check_cache" (
	"project_id" uuid NOT NULL,
	"tree" text NOT NULL,
	"command" text NOT NULL,
	"summary" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "check_cache_project_id_tree_command_pk" PRIMARY KEY("project_id","tree","command")
);
--> statement-breakpoint
CREATE TABLE "harness_limits" (
	"harness" text PRIMARY KEY NOT NULL,
	"until" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "check_cache" ADD CONSTRAINT "check_cache_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "events_task_id_type_idx" ON "events" USING btree ("task_id","type","id");