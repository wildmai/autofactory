CREATE TYPE "public"."act_action" AS ENUM('accept', 'rework', 'replan', 'escalate', 'abort', 'retry');--> statement-breakpoint
CREATE TYPE "public"."binding_status" AS ENUM('pending', 'verified', 'failed');--> statement-breakpoint
CREATE TYPE "public"."decided_by" AS ENUM('rule', 'supervisor', 'human');--> statement-breakpoint
CREATE TYPE "public"."harness_kind" AS ENUM('claude_code', 'codex');--> statement-breakpoint
CREATE TYPE "public"."judge_route" AS ENUM('auto', 'supervisor', 'human');--> statement-breakpoint
CREATE TYPE "public"."judge_source" AS ENUM('jev', 'llm_fallback', 'cache');--> statement-breakpoint
CREATE TYPE "public"."outbox_status" AS ENUM('pending', 'sent', 'failed', 'dead');--> statement-breakpoint
CREATE TYPE "public"."provider" AS ENUM('github', 'linear');--> statement-breakpoint
CREATE TYPE "public"."run_kind" AS ENUM('worker', 'supervisor', 'reviewer', 'jev_fallback', 'test_run');--> statement-breakpoint
CREATE TYPE "public"."run_status" AS ENUM('queued', 'running', 'succeeded', 'failed', 'timeout', 'cancelled', 'invalid_output');--> statement-breakpoint
CREATE TYPE "public"."task_state" AS ENUM('pending', 'ready', 'running', 'checking', 'deciding', 'accepted', 'rework', 'escalated', 'failed', 'cancelled', 'superseded');--> statement-breakpoint
CREATE TYPE "public"."work_kind" AS ENUM('idea', 'feature', 'bug', 'refactor', 'docs', 'ops', 'question', 'out_of_scope', 'scheduled', 'internal');--> statement-breakpoint
CREATE TYPE "public"."work_state" AS ENUM('received', 'triaging', 'needs_info', 'awaiting_human', 'planning', 'in_progress', 'replanning', 'accepting', 'awaiting_approval', 'done', 'rejected', 'escalated', 'paused', 'cancelled', 'failed');--> statement-breakpoint
CREATE TABLE "bindings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"provider" "provider" NOT NULL,
	"external_ref" jsonb NOT NULL,
	"status" "binding_status" DEFAULT 'pending' NOT NULL,
	"verification" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"verified_at" timestamp with time zone,
	"secret_id" uuid,
	"webhook_secret_id" uuid,
	"is_status_source" boolean DEFAULT false NOT NULL,
	CONSTRAINT "bindings_project_id_provider_unique" UNIQUE("project_id","provider")
);
--> statement-breakpoint
CREATE TABLE "checks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"task_id" uuid NOT NULL,
	"cycle" integer NOT NULL,
	"name" text NOT NULL,
	"ok" boolean NOT NULL,
	"summary" text NOT NULL,
	"detail" jsonb,
	"log_path" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "commands" (
	"id" uuid PRIMARY KEY NOT NULL,
	"work_item_id" uuid NOT NULL,
	"source_comment_id" text NOT NULL,
	"actor" text NOT NULL,
	"command" text NOT NULL,
	"args" text[] DEFAULT '{}' NOT NULL,
	"accepted" boolean NOT NULL,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "commands_source_comment_id_unique" UNIQUE("source_comment_id")
);
--> statement-breakpoint
CREATE TABLE "decisions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"work_item_id" uuid NOT NULL,
	"task_id" uuid,
	"cycle" integer,
	"action" "act_action" NOT NULL,
	"rule_id" text,
	"reason" text NOT NULL,
	"judgment_id" uuid,
	"run_id" uuid,
	"decided_by" "decided_by" NOT NULL,
	"actor" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"work_item_id" uuid,
	"task_id" uuid,
	"run_id" uuid,
	"type" text NOT NULL,
	"data" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "inbound_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"provider" "provider" NOT NULL,
	"delivery_id" text NOT NULL,
	"event_type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"processed_at" timestamp with time zone,
	"error" text,
	CONSTRAINT "inbound_events_delivery_id_unique" UNIQUE("delivery_id")
);
--> statement-breakpoint
CREATE TABLE "judgments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"work_item_id" uuid,
	"task_id" uuid,
	"checkpoint" text NOT NULL,
	"catalog_version" integer NOT NULL,
	"model_requested" text NOT NULL,
	"model_resolved" text,
	"state_hash" text NOT NULL,
	"request" jsonb NOT NULL,
	"answers" jsonb NOT NULL,
	"route" "judge_route" NOT NULL,
	"source" "judge_source" NOT NULL,
	"latency_ms" integer,
	"input_tokens" integer,
	"cost_usd" numeric(10, 4),
	"outcome" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"provider" "provider" NOT NULL,
	"op" text NOT NULL,
	"payload" jsonb NOT NULL,
	"idempotency_key" text NOT NULL,
	"status" "outbox_status" DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "outbox_idempotency_key_unique" UNIQUE("idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "plans" (
	"id" uuid PRIMARY KEY NOT NULL,
	"work_item_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"body" jsonb NOT NULL,
	"run_id" uuid,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "plans_work_item_id_version_unique" UNIQUE("work_item_id","version")
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" uuid PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"config" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "projects_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "role_versions" (
	"role_id" text NOT NULL,
	"version" integer NOT NULL,
	"project_id" uuid,
	"spec" jsonb NOT NULL,
	"prompt" text NOT NULL,
	"note" text NOT NULL,
	"created_by" text NOT NULL,
	"published" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "role_versions_role_id_version_pk" PRIMARY KEY("role_id","version")
);
--> statement-breakpoint
CREATE TABLE "roles" (
	"id" text PRIMARY KEY NOT NULL,
	"current_version" integer NOT NULL,
	"archived" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "runs" (
	"id" uuid PRIMARY KEY NOT NULL,
	"work_item_id" uuid NOT NULL,
	"task_id" uuid,
	"kind" "run_kind" NOT NULL,
	"role_id" text NOT NULL,
	"role_version" integer NOT NULL,
	"harness" "harness_kind" NOT NULL,
	"harness_version" text NOT NULL,
	"cycle" integer,
	"argv" text[] NOT NULL,
	"status" "run_status" DEFAULT 'queued' NOT NULL,
	"exit_code" integer,
	"session_id" text,
	"started_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"usage" jsonb,
	"transcript_path" text,
	"output" jsonb,
	"output_valid" boolean,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "schedules" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"cron" text NOT NULL,
	"timezone" text NOT NULL,
	"playbook" text NOT NULL,
	"issue_template" jsonb NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"next_run_at" timestamp with time zone,
	"last_run_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "secrets" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"rotated_at" timestamp with time zone,
	CONSTRAINT "secrets_name_unique" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "tasks" (
	"id" uuid PRIMARY KEY NOT NULL,
	"work_item_id" uuid NOT NULL,
	"plan_id" uuid NOT NULL,
	"key" text NOT NULL,
	"title" text NOT NULL,
	"role_id" text NOT NULL,
	"role_version" integer NOT NULL,
	"harness" "harness_kind" NOT NULL,
	"depends_on" text[] DEFAULT '{}' NOT NULL,
	"acceptance" jsonb NOT NULL,
	"allowed_paths" text[] DEFAULT '{}' NOT NULL,
	"state" "task_state" DEFAULT 'pending' NOT NULL,
	"cycle" integer DEFAULT 1 NOT NULL,
	"max_cycles" integer NOT NULL,
	"session_id" text,
	"branch" text,
	"worktree_path" text,
	"last_failure_class" text,
	"same_failure_streak" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "tasks_plan_id_key_unique" UNIQUE("plan_id","key")
);
--> statement-breakpoint
CREATE TABLE "tracker_links" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"provider" "provider" NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" uuid NOT NULL,
	"external_id" text NOT NULL,
	"external_number" text,
	"url" text,
	"last_synced_hash" text,
	"last_synced_at" timestamp with time zone,
	CONSTRAINT "tracker_links_provider_entity_type_entity_id_unique" UNIQUE("provider","entity_type","entity_id")
);
--> statement-breakpoint
CREATE TABLE "work_items" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"provider" "provider" NOT NULL,
	"external_id" text NOT NULL,
	"external_key" text NOT NULL,
	"url" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"author" text NOT NULL,
	"labels" text[] DEFAULT '{}' NOT NULL,
	"kind" "work_kind",
	"state" "work_state" DEFAULT 'received' NOT NULL,
	"risk_flags" text[] DEFAULT '{}' NOT NULL,
	"size" text,
	"parent_work_item_id" uuid,
	"triage" jsonb,
	"budget_usd" numeric(10, 4) NOT NULL,
	"spent_usd" numeric(10, 4) DEFAULT '0' NOT NULL,
	"paused_from" "work_state",
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "work_items_project_id_provider_external_id_unique" UNIQUE("project_id","provider","external_id")
);
--> statement-breakpoint
ALTER TABLE "bindings" ADD CONSTRAINT "bindings_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bindings" ADD CONSTRAINT "bindings_secret_id_secrets_id_fk" FOREIGN KEY ("secret_id") REFERENCES "public"."secrets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bindings" ADD CONSTRAINT "bindings_webhook_secret_id_secrets_id_fk" FOREIGN KEY ("webhook_secret_id") REFERENCES "public"."secrets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "checks" ADD CONSTRAINT "checks_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commands" ADD CONSTRAINT "commands_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_judgment_id_judgments_id_fk" FOREIGN KEY ("judgment_id") REFERENCES "public"."judgments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "judgments" ADD CONSTRAINT "judgments_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "judgments" ADD CONSTRAINT "judgments_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "judgments" ADD CONSTRAINT "judgments_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbox" ADD CONSTRAINT "outbox_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "plans" ADD CONSTRAINT "plans_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "role_versions" ADD CONSTRAINT "role_versions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "schedules" ADD CONSTRAINT "schedules_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_plan_id_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."plans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracker_links" ADD CONSTRAINT "tracker_links_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "work_items" ADD CONSTRAINT "work_items_parent_work_item_id_work_items_id_fk" FOREIGN KEY ("parent_work_item_id") REFERENCES "public"."work_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "events_project_id_id_idx" ON "events" USING btree ("project_id","id");--> statement-breakpoint
CREATE INDEX "judgments_checkpoint_created_at_idx" ON "judgments" USING btree ("checkpoint","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE UNIQUE INDEX "judgments_cache" ON "judgments" USING btree ("checkpoint","catalog_version","model_requested","state_hash") WHERE source = 'jev';--> statement-breakpoint
CREATE INDEX "runs_task_id_created_at_idx" ON "runs" USING btree ("task_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "tasks_work_item_id_state_idx" ON "tasks" USING btree ("work_item_id","state");--> statement-breakpoint
CREATE INDEX "work_items_project_id_state_idx" ON "work_items" USING btree ("project_id","state");