-- Closes Supabase's Data API (PostgREST) on our tables.
-- API and worker connect to Postgres directly: the tables must not be queryable over HTTP
-- with the Supabase keys (roles anon, authenticated, service_role).
-- See docs/m1/01-backend-architecture.md, "Database: Supabase, with a direct connection".

-- Existing tables, sequences and functions in the public schema.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated, service_role;--> statement-breakpoint
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated, service_role;--> statement-breakpoint
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM anon, authenticated, service_role;--> statement-breakpoint

-- Objects created in future by the role that runs the migrations (postgres).
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated, service_role;--> statement-breakpoint
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated, service_role;--> statement-breakpoint
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated, service_role;
