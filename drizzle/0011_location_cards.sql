ALTER TABLE "source_locations" ADD COLUMN "cuisine" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "source_locations" ADD COLUMN "opening_hours" jsonb;--> statement-breakpoint
ALTER TABLE "source_locations" ADD COLUMN "hours_note" text;