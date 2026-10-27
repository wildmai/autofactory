ALTER TYPE "public"."run_kind" ADD VALUE 'checker';--> statement-breakpoint
ALTER TABLE "findings" ALTER COLUMN "task_id" DROP NOT NULL;