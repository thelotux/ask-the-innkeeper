-- pgvector for the chunk vectors. In the `extensions` schema, like Supabase's other extensions:
-- the `vector` type resolves because `extensions` is in the search_path.
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA extensions;
