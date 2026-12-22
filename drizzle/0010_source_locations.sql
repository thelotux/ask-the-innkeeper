CREATE TABLE "source_locations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source_id" uuid NOT NULL,
	"name" text NOT NULL,
	"city" text NOT NULL,
	"address" text,
	"aliases" text[] DEFAULT '{}'::text[] NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "chunks" ADD COLUMN "location_id" uuid;--> statement-breakpoint
ALTER TABLE "sources" ADD COLUMN "locations_extracted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "source_locations" ADD CONSTRAINT "source_locations_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "source_locations_source_id_idx" ON "source_locations" USING btree ("source_id");--> statement-breakpoint
ALTER TABLE "chunks" ADD CONSTRAINT "chunks_location_id_source_locations_id_fk" FOREIGN KEY ("location_id") REFERENCES "public"."source_locations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chunks_location_id_idx" ON "chunks" USING btree ("location_id");