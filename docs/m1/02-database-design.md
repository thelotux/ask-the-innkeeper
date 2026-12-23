# M1 · Task 2 — Database design

Status: **up to date with what is built** (M1–M5 complete, M7 started, M6 postponed)
Updated: 2026-12-23

Entities, key attributes, relationships and constraints. The exact schema is in the modules' `infra/schema.ts` files and in the migrations in `drizzle/`.
Table ownership follows [Task 1](01-backend-architecture.md): each module writes only to its own.
There is no multi-tenancy: there is a single restaurant guide.

## 1. Diagram

```mermaid
erDiagram
    USER ||--o{ CONVERSATION : starts
    USER ||--o{ SOURCE : "adds (admin)"

    SOURCE ||--o{ CRAWL_RUN : "is crawled by"
    SOURCE ||--o{ DOCUMENT : "contains pages"
    SOURCE ||--o{ SOURCE_LOCATION : "has locations"
    SOURCE_LOCATION |o--o{ CHUNK : "is the subject of"
    DOCUMENT ||--o{ DOCUMENT_VERSION : "has versions"
    DOCUMENT |o--o| DOCUMENT_VERSION : "active version"
    CRAWL_RUN ||--o{ DOCUMENT_VERSION : "produced"

    DOCUMENT_VERSION ||--o{ CHUNK : "is split into"
    CHUNK ||--o{ CHUNK_EMBEDDING : "has vectors"
    EMBEDDING_INDEX ||--o{ CHUNK_EMBEDDING : contains

    CONVERSATION ||--o{ MESSAGE : contains
    MESSAGE ||--o{ MESSAGE_CITATION : cites
    CHUNK |o--o{ MESSAGE_CITATION : "cited by"
```

## 2. Entities

### `identity`

| Entity | Key attributes | Notes |
|---|---|---|
| **User** | id, email (unique), name, role, status | Roles `admin` (manages the sites) and `user` (chat). Empty table until M6 |

### `sources`

| Entity | Key attributes | Notes |
|---|---|---|
| **Source** | id, restaurant_name, root_url (unique), site_key (unique, computed), status, crawl_interval_hours, exclude_patterns, include_patterns, last_crawled_at, locations_extracted_at, created_by | A restaurant's site. `site_key` is the host without `www.`: `x.it` and `https://www.x.it/` are the same site. States `active`, `paused`, `removed` (no route changes them yet). Retrieval only uses `active` sites |
| **SourceLocation** | id, source_id, name, city, address (nullable), aliases, cuisine, opening_hours (jsonb, nullable), hours_note (nullable) | A restaurant location, extracted by a model from the site's text. Every extraction rebuilds them all, so the ids change. `opening_hours` holds the seven days, each one open (with its time slots), closed or not stated: missing data is not "closed". `Source.locations_extracted_at` says when |
| **CrawlRun** | id, source_id, status, started_at, finished_at, pages_found, pages_changed, pages_removed, error | A single crawl. States `queued`, `running`, `completed`, `failed`. At most one `queued` or `running` per site (partial unique index). Used for observability and debugging |

### `documents`

| Entity | Key attributes | Notes |
|---|---|---|
| **Document** | id, source_id, url (canonical), title, active_version_id (nullable), last_seen_at, deleted_at | A **page** of the site (or a linked file, e.g. a PDF menu). Unique `(source_id, url)`. `deleted_at` is set when the page disappears from the site |
| **DocumentVersion** | id, document_id, source_id, crawl_run_id (nullable), version_number, status, content_hash, storage_key, content_type, http_status, fetched_at, error, activated_at | Unique `(document_id, version_number)`. States: `fetched → processing → ready → active → superseded`, or `failed`. **At most one `active` version per page** (partial unique index). If a crawl is deleted, `crawl_run_id` becomes null: clearing the crawl history doesn't delete the content |

**Change detection:** at every crawl the hash of the page's content is computed. If it matches the last version that has not failed, nothing is created and only `last_seen_at` is updated. The hash covers the visible text for HTML and the bytes for PDFs.

### `ingestion`

| Entity | Key attributes | Notes |
|---|---|---|
| **EmbeddingIndex** | id, provider, model, dimension, status, activated_at | States `building → active → retired`. **At most one `active`** (partial unique constraint) |
| **Chunk** | id, source_id, document_id, version_id, location_id (nullable), ordinal, heading, content, context_header, token_count, FTS-indexed text | Unique `(version_id, ordinal)`. `context_header` = restaurant + page title + section, prepended to the content before embedding. `location_id` null = applies to the whole restaurant |
| **ChunkEmbedding** | chunk_id, embedding_index_id, embedding | PK `(chunk_id, embedding_index_id)`: the same chunk has one vector per index. Changing model builds the new index next to the old one |

### `chat`

| Entity | Key attributes | Notes |
|---|---|---|
| **Conversation** | id, user_id (nullable), title, deleted_at | `user_id` stays empty until M6 |
| **Message** | id, conversation_id, seq, role, content, status, search_request (nullable), prompt_id, prompt_version, models, usage (tokens), timings, error, completed_at | Unique `(conversation_id, seq)`. Roles `user`, `assistant` (`system` was removed in M5: the system prompt is in the code, versioned). States `streaming`, `completed`, `interrupted`, `failed`; `error` explains the `failed` ones and the answers the model cut short. Partial index on `streaming` messages for reconciliation. `search_request` is the search request: query, keywords, properNouns, the locations it is limited to, the maximum excerpts per restaurant and where it comes from (`rewrite`, `original`, `fallback`). `models` records the rewriting, embedding, rerank and answering models. `timings` holds the milliseconds of each step up to the first token (see [Task 3](03-data-flow.md)) |
| **MessageCitation** | id, message_id, chunk_id (nullable), marker, url, heading, score | Unique `(message_id, marker)`. `marker` is the excerpt's position in the ranking (up to prompt v2 it was the `[n]` reference in the text; since v3 the text has no numbers and all the pages given to the model are saved). `url` and `heading` are copied when the answer is written. If the chunk is deleted, `chunk_id` becomes null and the source is shown as no longer available |

### `platform`

| Entity | Key attributes | Notes |
|---|---|---|
| **IdempotencyKey** | key PK, user_id, request_hash, response, created_at | For repeated requests with the same `Idempotency-Key` header. **Not used yet:** adding a site doesn't need it (the duplicate gets a 409) |

## 3. Decisions

| # | Decision | Why |
|---|---|---|
| 1 | **No tenants**; users with role `admin` or `user` | A single guide with public content |
| 2 | **Document = page** (URL) of a site; version = the page's content at a given crawl | Keeping sites in sync becomes versioning: a changed page is a new version |
| 3 | **Chunks belong to the version**, not to the page | Staging the new version comes for free; citations stay verifiable over time |
| 4 | **Chunks and vectors**; the only structured data is the location card (`source_locations`, added in M5) | Dishes and prices go through the RAG; questions comparing the hours of all the restaurants don't (see Task 1) |
| 5 | `source_id` and `document_id` **denormalised on the chunk**, with a **composite FK** `(version_id, document_id, source_id)` → DocumentVersion | Retrieval filters by site and active version with fewer JOINs. The composite FK makes inconsistent combinations impossible |
| 6 | Citation with a **nullable `chunk_id`, SET NULL on delete**, and a copied URL | The conversation stays readable and the source link can still be shown |
| 7 | Vectors in a separate table from the chunk, one per embedding index | Changing model in staging, without touching the chunks |

## 4. Key integrity constraints

- **The active version belongs to the page:** composite FK `(active_version_id, id)` of Document → `(id, document_id)` of DocumentVersion.
- **Chunk consistency:** composite FK `(version_id, document_id, source_id)` → DocumentVersion. To support it, DocumentVersion has a unique constraint on `(id, document_id, source_id)` and, in turn, a composite FK `(document_id, source_id)` → Document.
- **One page per URL in each site:** unique `(source_id, url)` on Document.
- **A single active embedding index:** partial uniqueness on `status = 'active'`.

## 5. How the constraints serve the flows

- **Retrieval:** a chunk is a candidate if `chunk.version_id = document.active_version_id`, the page is not deleted, the site is `active` and the vector belongs to the active index.
- **Page changed:** the crawl creates v2 while `active_version_id` still points to v1. Ingestion produces v2's chunks, then `activateVersion` moves the pointer in a single transaction.
- **Page gone from the site:** the crawl sets `deleted_at` and it disappears from retrieval right away. The content is kept: if the page comes back it becomes visible again.
- **Site removed:** with the `removed` state it disappears from retrieval right away. The route to do this and the content clean-up come with M6.

## 6. Open points

- **M2 (decided):** URLs are normalised before saving (`sources/domain/url.ts`), and the hash covers the visible text, because raw HTML changes at every visit (tokens, dates, scripts).
- **M3 (decided):** `chunk_embeddings.embedding` is `vector(1536)`, with an HNSW index on cosine distance. pgvector columns have a fixed size: a future model with a different size will get its own table, created by the re-indexing.
- **M6:** the authentication mechanism and its tables in `identity`.
