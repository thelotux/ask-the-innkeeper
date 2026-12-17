CREATE TYPE "public"."embedding_index_status" AS ENUM('building', 'active', 'retired');--> statement-breakpoint
CREATE TABLE "chunk_embeddings" (
	"chunk_id" uuid NOT NULL,
	"embedding_index_id" uuid NOT NULL,
	"embedding" vector(1536) NOT NULL,
	CONSTRAINT "chunk_embeddings_chunk_id_embedding_index_id_pk" PRIMARY KEY("chunk_id","embedding_index_id")
);
--> statement-breakpoint
CREATE TABLE "chunks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"source_id" uuid NOT NULL,
	"document_id" uuid NOT NULL,
	"version_id" uuid NOT NULL,
	"ordinal" integer NOT NULL,
	"heading" text,
	"content" text NOT NULL,
	"context_header" text NOT NULL,
	"token_count" integer NOT NULL,
	"search_text" "tsvector" GENERATED ALWAYS AS (to_tsvector('italian', "chunks"."context_header" || ' ' || "chunks"."content")) STORED NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "chunks_version_ordinal_unique" UNIQUE("version_id","ordinal")
);
--> statement-breakpoint
CREATE TABLE "embedding_indexes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text NOT NULL,
	"model" text NOT NULL,
	"dimension" integer NOT NULL,
	"status" "embedding_index_status" DEFAULT 'building' NOT NULL,
	"activated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "embedding_indexes_model_unique" UNIQUE("provider","model","dimension")
);
--> statement-breakpoint
ALTER TABLE "chunk_embeddings" ADD CONSTRAINT "chunk_embeddings_chunk_id_chunks_id_fk" FOREIGN KEY ("chunk_id") REFERENCES "public"."chunks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chunk_embeddings" ADD CONSTRAINT "chunk_embeddings_embedding_index_id_embedding_indexes_id_fk" FOREIGN KEY ("embedding_index_id") REFERENCES "public"."embedding_indexes"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chunks" ADD CONSTRAINT "chunks_source_id_sources_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."sources"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chunks" ADD CONSTRAINT "chunks_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chunks" ADD CONSTRAINT "chunks_version_id_document_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."document_versions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chunk_embeddings_hnsw_idx" ON "chunk_embeddings" USING hnsw ("embedding" vector_cosine_ops);--> statement-breakpoint
CREATE INDEX "chunks_version_id_idx" ON "chunks" USING btree ("version_id");--> statement-breakpoint
CREATE INDEX "chunks_search_text_idx" ON "chunks" USING gin ("search_text");--> statement-breakpoint
CREATE UNIQUE INDEX "embedding_indexes_one_active" ON "embedding_indexes" USING btree ("status") WHERE "embedding_indexes"."status" = 'active';--> statement-breakpoint
-- In M2 `ready` voleva dire solo "testo pulito": quelle versioni non hanno chunk né vettori.
-- Tornano `fetched` e la riconciliazione le rimette in coda per l'ingestion completa.
UPDATE "document_versions" SET "status" = 'fetched' WHERE "status" = 'ready';
