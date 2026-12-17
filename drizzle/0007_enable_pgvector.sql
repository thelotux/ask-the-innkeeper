-- pgvector per i vettori dei chunk. Nello schema `extensions`, come le altre estensioni di
-- Supabase: il tipo `vector` si risolve perché `extensions` è nel search_path.
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA extensions;
