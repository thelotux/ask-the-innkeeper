-- Chiude la Data API (PostgREST) di Supabase sulle nostre tabelle.
-- API e worker si collegano direttamente a Postgres: le tabelle non devono essere
-- interrogabili via HTTP con le chiavi di Supabase (ruoli anon, authenticated, service_role).
-- Vedi docs/m1/01-backend-architecture.md, "Database: Supabase, con connessione diretta".

-- Tabelle, sequenze e funzioni già esistenti nello schema public.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated, service_role;--> statement-breakpoint
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated, service_role;--> statement-breakpoint
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA public FROM anon, authenticated, service_role;--> statement-breakpoint

-- Oggetti creati in futuro dal ruolo che esegue le migrazioni (postgres).
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated, service_role;--> statement-breakpoint
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated, service_role;--> statement-breakpoint
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON FUNCTIONS FROM anon, authenticated, service_role;
