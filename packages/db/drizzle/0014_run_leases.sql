CREATE TABLE "lane_leases" (
	"lane" text NOT NULL,
	"slot" integer NOT NULL,
	"owner" text NOT NULL,
	"lease_until" timestamp with time zone NOT NULL,
	CONSTRAINT "lane_leases_lane_slot_pk" PRIMARY KEY("lane","slot")
);
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "lease_owner" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "kill_requested_at" timestamp with time zone;