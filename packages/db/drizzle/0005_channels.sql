CREATE TABLE "channel_messages" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid,
	"work_item_id" uuid,
	"channel" text NOT NULL,
	"direction" text NOT NULL,
	"chat_id" text NOT NULL,
	"message_id" text,
	"root_message_id" text,
	"author_id" text,
	"author_name" text,
	"text" text NOT NULL,
	"idempotency_key" text,
	"status" text NOT NULL,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channel_messages_message" UNIQUE("channel","message_id"),
	CONSTRAINT "channel_messages_key" UNIQUE("channel","idempotency_key")
);
--> statement-breakpoint
CREATE TABLE "channel_threads" (
	"id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"work_item_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"chat_id" text NOT NULL,
	"root_message_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "channel_threads_item" UNIQUE("work_item_id","channel"),
	CONSTRAINT "channel_threads_root" UNIQUE("channel","chat_id","root_message_id")
);
--> statement-breakpoint
ALTER TABLE "channel_messages" ADD CONSTRAINT "channel_messages_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_messages" ADD CONSTRAINT "channel_messages_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_threads" ADD CONSTRAINT "channel_threads_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_threads" ADD CONSTRAINT "channel_threads_work_item_id_work_items_id_fk" FOREIGN KEY ("work_item_id") REFERENCES "public"."work_items"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "channel_messages_work_item_idx" ON "channel_messages" USING btree ("work_item_id");