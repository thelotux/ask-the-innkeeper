# M1 · Task 1 — Backend architecture

Status: **up to date with what is built** (M1–M5 complete, M7 started, M6 postponed)
Updated: 2026-12-23

The product works in Italian, so questions, prompts and site texts are quoted in Italian.

## 0. The product

A **restaurant guide you can question in natural language**, for end users. Example: "Which seafood restaurants are open on Sundays?". The sites and the interface are in Italian; the examples in these documents are translated.

- **Source of knowledge:** the **restaurants' websites**. An admin enters a site's URL; the system crawls it, extracts its content and keeps it up to date with periodic recrawls.
- **Everything goes through the RAG:** every question is answered by searching chunks and vectors. Dishes, prices and services stay as text split into chunks, with their vectors. **The only exception, added in M5, is the location cards** (address, cuisine types, opening hours), extracted from the same site: a comparison such as "who is open on Sunday?" has to look at every restaurant, and a search only returns a few passages.
- **No multi-tenancy:** there is a single guide. Users have one of two roles: **admin** (manages the sites) and **user** (chats).
- **Sources:** under each answer there are links to the site pages it comes from. The system picks them, not the model: the text has no citation numbers (decided in M5).

## 1. Shape of the system

A modular monolith: **one codebase, two processes**.

| Process | Entrypoint | What it does |
|---|---|---|
| API server | `apps/api` | Starts Fastify, registers the routes, handles HTTP and SSE |
| Worker | `apps/worker` | Starts BullMQ and connects the modules' use cases to the `crawl`, `ingestion`, `locations` and `maintenance` queues |

The answer evaluation (M7) is not a process: its checks and judge are in `apps/eval` and it runs from the command line with `scripts/eval-*.ts`.

`workers` **is not a module**: it is a process. The work of a job is a use case of the module that owns it, for example `ingestion/application/ingest-version.ts`. The worker only connects it to its queue. If the worker ever runs on separate machines, the deployment changes and the code stays the same.

### Runtime: Bun
All processes run on **Bun**, which runs TypeScript without a build, is compatible with npm and includes a test runner.

**Rule:** no Bun-specific APIs in the application code. We use standard npm libraries (Fastify, BullMQ, an npm Postgres client), so going back to Node.js would not require a rewrite.

Support status (checked in the official docs, 2026-12-16):
- **BullMQ:** official support for Bun.
- **Fastify:** not officially declared; it relies on `node:http`, which Bun lists as fully implemented.
- **Playwright** (needed for sites that build their content in JavaScript): the official requirements only list Node.js; since 1.65 its test runner works on Bun with limitations.

**Risk and way out:** if the headless browser causes trouble, only the crawling worker moves to Node.js; separate processes allow this without touching the architecture.

**Smoke test (2026-12-16): passed.** Fastify, BullMQ (with ioredis), Playwright and Postgres with pgvector work together on Bun 1.3.5. Details and lessons in [spikes/bun-stack](../../spikes/bun-stack/README.md).

**Bun 1.5.0 (2026-12-23):** with 1.3.5 the browser sometimes never started: 6 launches out of 331, three at a time, with a `Failed to connect` error from Bun's `child_process`. It also seems to be why a CI run hung. With 1.5.0, no hangs in 477 launches.

### Database: Supabase, with a direct connection
**Supabase is the platform:** Postgres with pgvector and full-text search, Storage for the downloaded files, Studio to inspect the data. Locally, its CLI starts everything in Docker. Redis is separate, for BullMQ.

**API and worker talk to Postgres directly**, with a Postgres driver, **not** with `supabase-js`/PostgREST:
- atomic operations (`registerVersion`, `activateVersion`, adding a site, deletions) are **ordinary transactions in the modules' code**. `supabase-js` can't group several queries in a transaction: with PostgREST each one would become an SQL function in the database;
- no extra HTTP hop in the chat path (goal: 3 s to the first token);
- from Supabase's libraries we only use the Storage client (`@supabase/storage-js`).

**Pooler in transaction mode from day one**, locally too (enabled in `supabase/config.jsonc`), so development behaves like production:
- each container has a small pool; the pooler shares a few real connections among all of them;
- constraints: no prepared statements, no session features (`LISTEN/NOTIFY`, session advisory locks);
- **migrations use the direct connection**, not the pooler.

**Rule for the worker:** never keep a transaction open during slow work (Playwright downloads, embedding calls). Do the work first, then save in a short transaction.

**Data access: Drizzle ORM.**
- The **schema is in TypeScript**; each module has its own in `infra/schema.ts`. It is the single source of truth: the types derive from it.
- **`drizzle-kit` generates the migrations** in the `drizzle/` folder and they **must always be reviewed**. What Drizzle can't express (e.g. the Data API permissions) is written by hand in a custom SQL migration.
- The Supabase CLI only starts the local stack and doesn't manage migrations: two migration tools would let the schema and the database drift apart.
- Driver: postgres.js **v3** (the one documented by Drizzle and Supabase; v4 changes how parameters are typed), with `prepare: false` for the pooler.
- Drizzle schemas may import other modules' schemas **only** to declare foreign keys: it is the only exception to the `index.ts` rule, and dependency-cruiser checks it.

**Redis and "half-open" connections.** Redis connections with short commands (API, queue producers) use a `socketTimeout`: if Redis disappears behind a proxy that keeps the socket open, the client never gets an error and would hang forever. The BullMQ Workers' blocking connections don't use it, because for them a long wait is normal. Health checks always have their own timeout.

**Security:**
- **The Data API (PostgREST) is not used, so it is closed:** the `anon`, `authenticated` and `service_role` roles have no permissions on the tables, existing or future. This reduces the attack surface: the database can't be queried over HTTP.
- **A dedicated role for the application**, with permissions only on the tables it uses; a separate, more powerful role only for migrations. Never the `postgres` superuser at runtime. Not built yet (section 8).
- **Network restrictions** on the production database: access only from our containers' IPs. On Supabase they apply to both the pooler and the direct connection. Not built yet (section 8).
- Credentials only as secret environment variables. No `service_role` key in the code.

## 2. Folder structure

```
src/
  apps/
    api/          # Fastify bootstrap, HTTP routes (routes/), test page (web/), Bull Board
    worker/       # BullMQ bootstrap, one file per queue
    eval/         # answer checks and judge (M7)
    queues.ts     # queues and jobs: where the modules are wired together
  modules/
    identity/     # only the schema for now (M6)
    sources/
    documents/
    ingestion/
    retrieval/
    chat/
  platform/       # shared infrastructure, no business logic
    config/       # environment variables, validated at startup
    db/           # Postgres pool (through the Supabase pooler), transactions
    queue/        # Redis connection
    storage/      # FileStorage interface + Supabase Storage adapter
    ai/           # LlmProvider, EmbeddingProvider, RerankProvider, PdfReader interfaces + OpenRouter adapters
    http/         # authentication hook
    idempotency/  # only the table, not used yet
    observability/# logger
    process/      # orderly shutdown, timeouts
```

Internal structure of each module (only the folders it needs):

```
modules/<name>/
  index.ts        # public API: the ONLY file other modules may import
  domain/         # pure rules, no database or network
  application/    # use cases
  infra/          # Drizzle schema, SQL queries, adapters
```

`chat` splits its use cases into `conversations/` and `orchestration/` (see below). HTTP routes and BullMQ workers live in `apps/`: they read the request or the job and call a use case of the module.

## 3. Modules

### `identity`
- **Status:** postponed to M6. Only the `users` table exists, still empty; a temporary admin token takes its place (see `sources`).
- **Responsibility:** authentication, users and roles (`admin`, `user`). For each request it resolves the **RequestContext**: `userId` and `role`.
- **Owns:** users, credentials.

### `sources`
- **Responsibility:** the **restaurant sites** to monitor and their **crawling**:
  - discovering the site's pages (internal links, sitemaps), staying on the starting domain;
  - respecting robots.txt and request rate limits;
  - downloading the pages, with a headless browser for JavaScript sites, and the linked files (PDF menus);
  - **detecting changes** through a content hash: a changed page becomes a new version, an unchanged page produces nothing, a missing page is marked as deleted;
  - periodic recrawls and the daily clean-up of old versions (repeating BullMQ jobs).
- **Owns:** sources (the sites), source_locations (the restaurants' locations), crawl_runs (the individual crawls).
- **Uses:** `documents`, to register pages and new versions.
- **Crawling rules (decided in M2):**
  - **Playwright for every page**, without trying a plain HTTP request first: a site has 5–20 pages, and the speed isn't worth a fragile rule for deciding when the browser is needed. Images, videos and fonts are blocked to load faster. PDFs are downloaded with `fetch` (headless Chromium doesn't open them as pages; on Bun, Playwright's HTTP client can't connect to sites, ECONNREFUSED even on example.com). Files over 20 MB are discarded.
  - **Limits:** at most 50 pages and depth 3 per site; at most 100 requests, so a site full of broken links doesn't keep the worker busy forever.
  - **Only information about the restaurant:** default exclusions on the path (blogs, news, CMS archives, dates in URLs except `/wp-content/uploads/`, technical areas, legal pages such as cookies, privacy, terms and conditions), and article sitemaps are skipped. Each site has `exclude_patterns` and `include_patterns` set by the admin; inclusions win, for example to re-enable a news section that contains the opening hours.
  - **Good manners:** robots.txt following RFC 9309 (missing = everything allowed; unreachable or 5xx error = no crawl), the target of a redirect checked against the same rules, one request at a time per site with a pause of at least 1 s (more if robots.txt asks for it, up to 10 s), user agent `InnkeeperBot`.
  - **Only public addresses:** the browser and every download go through a small local proxy (`infra/public-proxy.ts`) that resolves the name, checks the address and connects to that same address. A redirect, a sitemap or a page's JavaScript can't reach the private network, not even with a public name that resolves to a private address. `localhost` and private IP addresses are also refused when a site is added.
  - **Same site:** `www.x.it` and `x.it` match; subdomains (e.g. `prenota.x.it`) don't.
  - **Bounded waits:** on Bun, Playwright sometimes loses a browser response and waits forever, even while starting or closing (seen on 3 sites out of 10; the same sites worked when retried on their own). Each page has a maximum time of 50 s, then it is retried once with a new browser. The same happens if the browser dies while loading a page (seen once in CI). Starting the browser has a limit of 20 s and one retry; closing waits 10 s at most. A crawl that doesn't download a single page is `failed`.
  - **Content hash:** of the visible text for HTML, of the bytes for PDFs. Pages are saved in UTF-8 whatever the original encoding was.
  - **Missing pages:** only after a crawl that completed, was not truncated by the page limit and found at least one page; otherwise a page that wasn't visited would look removed. Only 404 and 410 say that a page no longer exists. If even one page fails for a temporary error (timeout, 5xx), only the 404 and 410 pages are hidden: the pages linked only from the failed one were never visited. The cost: while a page keeps failing, removed pages with no 404 stay visible.
- **Adding a site (decided in M2):** `POST /sources` → `createSource` (see Scenario A in [Data flow](03-data-flow.md)). Validation: http(s) URL (a domain without a scheme is taken as https), crawl rules that compile, recrawl interval from 1 hour to 1 year. The unique constraint on `site_key` blocks duplicates, even with simultaneous requests.
- **Authentication until M6:** a **temporary admin token** (`ADMIN_API_TOKEN`, at least 32 characters) sent as `Authorization: Bearer <token>`. A hook in `platform/http/auth.ts` resolves the `RequestContext` (`userId`, `role`); the routes only check the role with `requireRole("admin")`. In M6 only the hook changes. If no token is configured, admin routes always return 401.
- **Crawl job (decided in M2):**
  - `requestCrawl` creates the `queued` CrawlRun and queues the job with `jobId = crawlRunId`. **Only one crawl queued or running per site** (partial unique index): a second request returns the existing one.
  - `runCrawl` is idempotent: a CrawlRun that is already `completed` or `failed` is not run again.
  - **Errors:** 3 attempts with an increasing wait (starting at 1 minute). Between attempts the CrawlRun goes back to `queued`; after the last one it becomes `failed` with the message. An unreadable robots.txt fails the crawl without retrying: the next recrawl tries again.
  - **A new Chromium for each crawl**, 2 parallel crawls per worker. Playwright's signal handlers are disabled, because they would end the process before the orderly shutdown: this way, when the worker receives SIGTERM, it waits for the running crawl to finish.
  - The BullMQ queues and their jobs are defined in `apps/queues.ts`, where the modules are wired together: `sources` and `documents` only know their own interfaces (`CrawlQueue`, `VersionNotifier`).

### `documents`
- **Responsibility:** the downloaded **pages** (one document = one URL of a site), the original file in storage (HTML or PDF), the **life cycle of the versions** and deletion.
- **Owns:** documents, document_versions.
- **Life cycle of a version:** `fetched → processing → ready → active → superseded`, with `failed` as an exit.
- **Key public API:**
  - `registerVersion(...)`: saves a new version of a page and, **after the commit**, publishes the `DocumentVersionFetched` event;
  - `activateVersion(versionId)`: the only way to make a version searchable. It rejects versions that are not `ready`. When it activates v2, v1 becomes `superseded` in the same transaction. If v2 is already active when v1 finishes late, v1 becomes `superseded` without ever being active.
- **Version rules (decided in M2):**
  - **Comparison with the last version that has not failed.** If the last one is `failed` and the content is identical, a new version is still created: ingestion retries on its own at the next crawl. A page that always fails for a stable reason (e.g. a corrupt PDF) produces one failed version per crawl: at one crawl a week, that is a small and visible cost.
  - **The last 10 versions of each page are kept.** A daily job (`prune`, which calls `pruneOldVersions`) deletes the rows and files of the older ones, but only if they are finished (`superseded`, `failed`): never the active one or one being processed. Rows first, then files, so at worst some orphan files are left.
  - **Files in storage:** private bucket `pages`, key `<sourceId>/<versionId>.<html|pdf>`. HTML is saved after the JavaScript has run, in UTF-8.
  - **Two parallel registrations of the same page** are serialised by the lock on the page row and by checking the hash again inside the transaction: only one version is created.
  - **Missing pages:** `deleted_at` is set and the content is kept; the page becomes visible again if it comes back. A crawl that finds no pages hides nothing, because it is almost always an error.
  - **Storage** is used only by the worker: the Supabase secret key never reaches the API.

### `ingestion`
**Responsibility:** the asynchronous pipeline parse → clean → chunk → embed → index, and the extraction of the locations.
**Owns:** chunks, chunk_embeddings, embedding_indexes.
**Uses:** `documents` (reads the version, updates its status, calls `activateVersion`), `sources` (restaurant name, locations), `platform/ai` and `platform/storage`.

**Job order:** clean text → chunks → embeddings (outside any transaction: this is the slow part) → one short transaction replaces the version's chunks and vectors → `ready` → `activateVersion`. If the embeddings fail nothing is left in the database and the job is retried. A page with no text after cleaning fails right away (retrying would change nothing); a temporary error is retried, 5 attempts in all, then the version is `failed`.

**Cleaning (decided in M2).** The result is **Markdown** that keeps headings, lists and tables (needed to split the chunks by section), saved in storage next to the original file (`<sourceId>/<versionId>.md`). A simple rule, one page at a time:
- navigation, page header, cookie banners, booking widgets, forms, images and media are always removed;
- **the page footer stays only on the home page** (the page at the site's root): it often holds the phone number, address or hours, and this way they appear once instead of on every page. Limitation: a site that starts from a sub-path (`/it/`) has no home page for this rule;
- headers and footers inside `main`, `article` or `section` are content and stay (e.g. the heading of a menu section);
- links become plain text. Only those that move within the page ("torna su", "vai al contenuto") are removed, recognised by their text. Removing every `#` link made dishes disappear, because some sites write them inside `<a href="#">` (47 items out of 201 in one menu).

**PDFs are always transcribed by a multimodal model** (`PDF_MODEL`, default `anthropic/claude-haiku-5.5`, through OpenRouter with the PDF as input). Text extracted directly lost the layout: prices in a column came apart from the dishes (and in a different order), headings in decorative fonts were unreadable, columns got mixed.
- The model rewrites the document in Markdown: `# Menu`, one `## ` section per course, with the standard category in brackets when the name doesn't say it ("A good start (starters)"), one line per dish with price, description and allergens, and the allergen legend. The prompt is versioned (`pdf-transcription@1`).
- If the model fails the job is retried, and in the end the version is `failed`: there is no fallback to the raw text. A truncated response is an error.
- Transcribed prices that don't appear in the PDF's text raise a warning in the log and don't block: the PDF's text sometimes splits them ("9l'etto .50 €" for 9,50 €).
- First measurement (a 12-page menu): 12 chunks, all prices correct, ~25 s and ~$0.007. It is done again only when the PDF changes.

**Chunking (decided in M3):** one chunk per section of the Markdown.
- A section starts at a level 1–3 heading; on a menu these are the courses. The heading path ("Menu › Starters") is the chunk's heading.
- Smaller headings (a dish) stay attached to the paragraphs that follow them: a dish is never separated from its price.
- A section over **~400 tokens** is split between blocks, with no overlap; every piece keeps the same heading. A section under ~30 tokens is merged into the next one.
- A short section merged into the next one brings its heading along in bold, so it stays searchable, and the section that receives it repeats its own: without this, a wine from the "Calici" section ended up in the list of starters.
- Tokens are estimated from characters (~4 per token): an estimate is enough to decide where to cut.

**Context in the chunk:** before embedding, each chunk gets a header with the restaurant's name, the page title and the section (without repeating the page title when the section starts with the same one). Without it, a chunk like "Tagliatelle al ragù 14 €" doesn't say which restaurant it is about. The header is also part of the full-text search (Italian FTS, generated column).

**Embeddings (decided in M3):** `openai/text-embedding-3-small` through **OpenRouter**, 1536 dimensions, in batches of 64 texts. The calls only accept providers that don't retain data (`data_collection: "deny"`), with no fallback to other providers, because vectors from different providers may not be comparable. The model doesn't distinguish questions from documents.

**Active index:** the first job creates the index for the configured model, already `active`. If the active index belongs to another model the job fails: changing model is a re-indexing, vectors are never mixed. The procedure for that is not built yet (section 8).

**Reprocessing:** if the cleaning or chunking rules change, `bun run reindex <url> | --all` rebuilds text, chunks and vectors of the active versions from the saved files, without a crawl; `--dry-run --lines` first shows the lines that would change. The version stays active and the chunks are replaced in one transaction. PDFs are not transcribed again.

**Locations (decided after adding the first restaurant with several):** a model (`LOCATION_MODEL`, default Haiku 5.5, prompt `location-extraction@6`) reads the site's indexed text, 2,500 characters per page with the home page first, and returns the name, town, address and other names of each location. It costs less than $0.005 per site.
- **When:** the `extract` job (queue `locations`, `jobId = sourceId`) starts when the site is idle: crawl closed and no versions left to process. Both the crawl and the ingestion workers check this, and whichever finishes last queues the job. A crawl with nothing new doesn't queue it, unless the site has never had locations. To run it by hand: `bun run extract-locations <url> | --all`.
- **Hours and cuisine:** the same call extracts the cuisine types and the opening hours day by day. The passages about hours from every page go at the top of the message, because they are often at the bottom of a page, beyond the cut. When pages contradict each other the most detailed one wins, and the other goes in a note.
- **Corrections in code:** the model doesn't always give the same result, so three rules don't depend on it: a location's name always contains the restaurant's (`withRestaurantName`), two locations in the same town always have another name to tell them apart, if the site gives one (`withDistinctAliases`), and "pesce" (seafood) only counts as the main cuisine (`cleanCuisine`).
- **Why not Google Places:** with billing in the European Economic Area, the permitted uses are a closed list that doesn't include a restaurant guide, and opening hours can't be stored (terms read on 2026-12-22). OpenStreetMap has the hours of only 3 of our restaurants.
- **Which location a chunk belongs to:** cities and other names are looked up in the URL, page title and section heading, never in the content. Another name ("Stella Polare") wins over the city; between two locations in the same city, the one without other names wins. No match, or more than one: the chunk applies to the whole restaurant (`location_id` null). With a single location they all stay null.
- Locations and assignments are replaced in one transaction. If the model fails, the old ones stay. New pages immediately get their location from the known ones.
- The extraction is not identical every time: for a location just outside the town it is named after, the town and the other name swapped between two runs. The filter looks for both, so the result doesn't change.

### `retrieval`
- **Responsibility:** dense search (pgvector), sparse search (FTS), hybrid search with Reciprocal Rank Fusion, reranking and filters.
- **Owns:** no tables. It **reads** in SQL the chunks of `ingestion`, the pages of `documents` and the sites of `sources`.
- **Filters always applied inside the query:** active version, page not deleted, site active, active embedding index. Optional: limit the search to one or more sites, or to one or more locations.
- **City filter:** if the question names the city or another name of a known location (`findMentionedLocations`, whole-word comparison, no model), only the restaurants with that location are searched, and of these only the chunks of that location or valid for the whole restaurant. A city with no known locations doesn't filter. A site whose locations are unknown doesn't appear in questions about a city. Once the city is found, its name is removed from the search text (`withoutPlaces`), not from the reranker's: otherwise contact pages ranked above menus.
- **How it searches (decided in M4):**
  1. the question's vector is computed outside any transaction;
  2. in a read-only transaction: vector search (HNSW, cosine distance, iterative scan `relaxed_order` and `ef_search` 100, so the filters don't remove results) and Italian full-text search, 40 candidates each. In the full-text search the question's words are joined with **OR**: with AND, a question like "how much does the fried pizza cost?" would find nothing, because "cost" is not in the text;
  3. **Reciprocal Rank Fusion** (k = 60) over the two rankings: only the position counts, because similarity and text score are not comparable;
  4. **duplicates** are removed: nearly identical texts from the same site (contacts and reviews repeated on every page), except those from different locations or with different numbers;
  5. the top 20 go to the **reranker** (`cohere/rerank-5-pro` through OpenRouter, 2 s timeout), which returns at most 10. If the reranker fails the fusion order is kept, without the cutoff, and a warning is logged: a slightly less precise answer is better than none;
  6. **cutoff:** only chunks with at least **half the top score** go to the LLM. Reranker scores vary a lot from question to question (the right chunk can score 0.2 or 0.8), so a fixed threshold would cut correct answers. If even the best chunk is below **0.15**, the site doesn't have the answer and no chunk goes to the LLM: the chat can then say it doesn't know. On the evaluation set, the best chunk scores 0.008–0.093 for questions with no answer and at least 0.199 for those with one;
  7. **per-restaurant limit:** if the question names no restaurant (`questionScope`, comparison on the name without words such as "ristorante" or "trattoria") and concerns several sites, the LLM gets at most **3 chunks per restaurant**, and the 10 places are handed out in rounds: each one's best first. The limit already applies to the candidates (4 per restaurant, up to 32 for the reranker): applied only at the end, the big sites would already have pushed out the others. Without it, "Where can I eat in Pescara?" gave 9 chunks out of 10 from the same site;
  8. if the active index belongs to a different model from the question's, the search refuses to run: vectors from different models are not comparable.
- **Evaluation:** `bun run eval:retrieval` runs a fixed set of questions (`eval/retrieval/questions.local.json`) and compares the four strategies (vectors only, text only, hybrid, hybrid + rerank) on @1, @3, @10 and MRR. The metrics are computed on what would go to the LLM, after the cutoff.

  First measurement (2026-12-18), 20 questions with an answer and 5 without, on the trattoria's site:

  | Strategy | @1 | @3 | MRR | Chunks to the LLM |
  |---|---|---|---|---|
  | Hybrid + rerank | 85% | 100% | 0.92 | 3.1 on average; none for 5 out of 5 questions with no answer |
  | Vectors only | 80% | – | 0.87 | always 10 |

  Median ~0.8 s per question. The evaluation only searches the set's own site (`rootUrl`), because the questions don't name the restaurant; repeated with the location filter (2026-12-22) it gives the same numbers. Searching every restaurant (three at the time), @1 drops to 55%: this is not a search error, since other menus answer those questions too. The set is small and the questions were written while looking at the chunks: the numbers are an indication, not a measure of quality.

### `chat`
A single module, organised in two subfolders:
- `conversations/`: creating and reading conversations, messages, history.
- `orchestration/`: receives the question, calls retrieval, builds the context and the prompt, streams the LLM's answer over SSE, picks the pages to show as sources and saves the answer.

**Owns:** conversations, messages, message_citations.

**Prompts:** versioned templates in the repository (`chat/domain/prompts.ts`). Each message records the id and version of the prompt used.

**Routes (M5):** `POST /conversations`, `GET /conversations/:id`, `POST /conversations/:id/messages` (SSE response). Until M6 they require the temporary admin token and `conversations.user_id` stays empty: each question makes paid calls, so the chat can't be open to everyone.

**How it answers a question:**
1. it saves the question and the empty answer in `streaming` (consecutive seq, lock on the conversation);
2. **rewriting** (only from the second message): the model turns the latest question and the last 6 messages into `{query, keywords, properNouns}` with structured output. Budget 2.5 s; if it runs over or fails, the search uses the question plus the user's previous question (fallback). The rewritten question is used for the search and also goes to the answering model, next to the original one: with only "and Taverna 12?" after a question about hours, it answered for today only. Failed or interrupted answers don't enter the history;
3. hybrid **search** + rerank: vectors and reranker on `query`, full-text search on query + keywords + proper nouns;
4. streamed **answer**: recent history + a message with date and time, location cards, excerpts (restaurant, location, header, text; no numbers or URLs) and the question. The prompt asks the model to answer only from the cards and excerpts, naturally, without naming sources or adding references, and to start with "Non trovo questa informazione…" when the information is missing. Answers in the history are stripped of markers: those saved with prompts v1–v2 contained them, and the model ended up comparing old numbers with new excerpts. If the search finds nothing, the model receives "Testi dai siti: nessuno";
5. **sources:** the pages of the excerpts given to the model, in ranking order. If the model says the information isn't there, or wrote nothing, the answer has no sources;
6. **saving** at the end of the answer, in one transaction: text, status, search request, prompt, models, tokens, timings of each step and sources (`message_citations`, with `marker` = position in the ranking). URL and header are copied, so the source stays readable even after the chunk is gone (`chunk_id` becomes null).

**Location cards (prompts v9–v14):**
- In questions about several restaurants the model receives each location's card (address, cuisine types, hours for the seven days, notes): all of them, or only those of the named city. If the question names a restaurant, only that restaurant's. It also receives the date and time, for "tonight". Without the cards "Which seafood restaurants are open on Sundays?" had no correct answer: the hours were not among the 10 excerpts.
- If the question asks about a day or a moment ("Sunday", "Monday evening", "now") or a cuisine type, code splits the locations into open, to be checked and closed (`askedTime`, `openAt`, `withAskedCuisine`): left to the model, the comparison went wrong even with the right hours in front of it.
- When looking for a restaurant by cuisine type ("seafood restaurants", `asksVenueByCuisine`) the text search is also limited to the locations that declare it: a text about the hours of an Abruzzese restaurant was enough to make it appear among the seafood restaurants. For a dish ("who makes fried fish?") the search covers everything.
- Closed locations are listed to the model only if none is open, if there is a single restaurant or if the question is about a cuisine type (v13): there they are few, while in a long list the model mixed them up with the open ones.
- A question about hours that names no day gets the whole week, closing days included (v14).
- The cards cost about 130 tokens per location: with hundreds of locations they will have to be filtered first.

**Locations in the answer (prompts v5–v8):**
- Each excerpt carries its location, and if the question names a city the model also gets the list of matching locations with their addresses. Without the list, "where can I eat in Pescara?" forgot the locations whose contact details were not among the 10 excerpts.
- For a location with no excerpts it gives only the name and address (v6): before, it said the site was not available.
- If the answer covers several restaurants, one line each with only what was asked (v7).
- The model sees only part of each site, so it may not say "the site doesn't say" or infer a no from missing data (v8).

**SSE events:** `start` (message ids) → `sources` (search request and excerpts given to the model) → `delta` (pieces of text) → `done` (status, pages to show as sources, timings).

**Errors:** client disconnected → generation is cancelled and the text so far is saved as `interrupted`; model stopped before the end (out of tokens) → also `interrupted`, with the reason saved, so half a list doesn't look complete; model error → `failed`, with the error saved; API crash → reconciliation (every 5 minutes) marks as `failed` the answers stuck in `streaming` for more than 5 minutes. An answer with no text is saved as `failed`.

**Models:** `anthropic/claude-haiku-5.5` for both rewriting and answering (`REWRITE_MODEL`, `ANSWER_MODEL` in `.env`), through OpenRouter with `data_collection: deny`. On OpenRouter, Haiku 5.5 reasons at `medium` level by default; we set it for each call:
- **Rewriting:** off (`reasoning: {enabled: false}`), because it has a 2.5 s budget.
- **Answering:** `effort: low`, with `max_tokens` at 4,000 because reasoning tokens count towards the limit (with a low limit they ran out before any text was written: an empty answer). Measured on 2026-12-22 on the list of starters split over two pages: complete 16 times out of 16, against 34 out of 40 without reasoning; in exchange the model starts writing after 2.5–7.5 s instead of ~0.6 s.
- **PDF transcription:** default level; accuracy matters there and nobody is waiting.

**Current timings (2026-12-23, 147 `eval:chat` answers):** first token after 3.5 s at the median and 7.0 s at the 95th percentile; ~2 s for a single fact, ~4.8 s for lists and comparisons, ~6.7 s for follow-ups. The 3 s budget is not met: it is the price of `low` reasoning, accepted in exchange for complete lists.

**Timings before reasoning was added (2026-12-18, trattoria):** first token in ~2.3 s for the first question, ~3.4–3.8 s for follow-ups. The main costs were the structured rewrite (~1.2–2 s, against ~0.5 s for a plain response from the same model) and the question's embedding (~0.5–0.9 s).

**Test page:** `GET /chat` serves a single HTML file (`apps/api/web/chat.html`, JavaScript with no build step) to chat from the browser and see each answer's diagnostics. It is on the same origin as the API, so there is no CORS; the page is public, the routes it calls require the token. A real frontend will replace it when needed.

### Answer evaluation (M7)
`bun run eval:chat` asks the chat real questions (49 cases over the 13 restaurants, in `eval/chat/cases.local.json`: facts, hours, lists, comparisons, conversations, questions with no answer) and repeats each case 3 times, because the same error may appear in only some of the answers. An answer is correct if it passes two exams:
1. **code checks** (`apps/eval/checks.ts`): what must be there and what must not. They find incomplete lists and misplaced restaurants;
2. **a judge model** (`apps/eval/judge.ts`, `JUDGE_MODEL`, Sonnet 5.6: more capable than the answering one): it compares the answer with the same material given to the chat and reports invented facts, contradictions and off-topic answers. It must quote the exact words of the answer: if the quote isn't there, the report is discarded.

Results (2026-12-23):
- **Check of the judge:** it recognised 10 deliberately wrong answers out of 10, with no false alarms on 10 correct ones.
- **First measurement:** 138 correct answers out of 144 (96%), median wait 2.7 s.
- **After fixing the hours (prompt v14):** 146 out of 147 with the code checks only; the judge has not been run again on the whole set.

A full run needs about $2 of available credit on OpenRouter: with less, parallel calls are rejected and the case is reported as not answered. The expected answers come from the saved texts of the sites: if a site changes, they must be updated.

Which restaurants to index is a local choice: the question sets name them, so they are git-ignored (`eval/**/*.local.json`). The repository has a small example of each, about an invented restaurant; the commands use it when there is no local set.

## 4. Codebase rules

1. **A module writes only to its own tables.** To change another module's state, it calls that module's public API (`index.ts`).
2. **Justified exception:** `retrieval` reads chunks, pages and sites directly in SQL, because the hybrid search with its filters must be a single efficient query. In exchange we accept the coupling to the schema: whoever owns it must take this into account when changing it.
3. **No circular dependencies between modules.** dependency-cruiser checks this (`bun run boundaries`, included in `bun run check`), and CI runs it too (`.github/workflows/ci.yml`).
4. **`platform/` doesn't know the modules**: modules depend on `platform`, never the other way round.
5. **The LLM only sees valid content:** active version, page not deleted, site active. The guarantee is structural (a filter in the query), not left to a later check.

## 5. Dependency graph

```
 chat ──► retrieval ──► sources ──► documents
   │                      ▲  ▲          ▲
   └──────────────────────┘  │          │
                         ingestion ─────┘
```

- `sources → documents` (registers pages and versions)
- `ingestion → documents` (version status, activation), `ingestion → sources` (restaurant name, locations)
- `retrieval → sources` (locations and cities named in the question); it also reads the tables of `ingestion`, `documents` and `sources` in SQL
- `chat → retrieval`, `chat → sources` (day and time asked about, who is open)
- `identity` is not used yet: in M6 the authentication hook and `chat` will use it.

### How ingestion starts without creating a cycle
`ingestion` depends on `documents`. If `documents` called `ingestion` when a new version arrives, we would have a cycle.
**Decision:** `documents` publishes a `DocumentVersionFetched` event and owns its contract. `ingestion` consumes it from the worker. `documents` imports nothing from `ingestion`.

### New version: direct enqueueing + reconciliation
Saving a downloaded page touches three systems (storage, Postgres, Redis), and only Postgres is transactional. We get reliability from the order of the operations and from the versions' **explicit states**:

1. **The file goes to storage first.** If a later step fails an orphan file is left. An orphan file is harmless; a record pointing to a missing file is not.
2. **A single Postgres transaction** writes the page (if new) and the version (`fetched`, storage key, content hash). Either everything is saved or nothing is.
3. **After the commit**, `documents` publishes the `DocumentVersionFetched` event and the ingestion job is queued with `jobId = versionId` (BullMQ drops duplicates). If enqueueing fails it is logged and we carry on: step 4 takes care of it.
4. **Reconciliation (thresholds decided in M2):** a periodic job every 5 minutes.
   - Versions in `fetched` for more than 10 minutes, or in `processing` or `ready` and created more than 30 minutes ago (ingestion takes seconds, minutes with embeddings): they are notified again. From `processing` the job starts over; from `ready` only the activation is left.
   - CrawlRuns in `queued` for more than 10 minutes: they are queued again.
   - CrawlRuns in `running` for more than **1 hour** (a crawl takes about twenty minutes at most): the worker died and BullMQ gave up, so they become `failed`. Without this the site would be blocked forever, because it allows only one open crawl. The updates in `runCrawl` only apply to a crawl that is still open, so a job that is still alive doesn't reopen a crawl closed as stuck.
   - Sites with a page activated after their locations were last read, no open crawl and nothing left to process: the `locations` job is queued. It is normally queued when a page or a crawl succeeds, so it would be missed if the last one failed. An extraction that failed on every attempt is not repeated here, but when new pages arrive.
   - Queueing again is safe: if a job with the same id is still waiting or running, nothing happens; if it has already finished (BullMQ keeps finished jobs for a few days and would ignore the id), it is removed and queued again.

**Periodic recrawl (decided in M2):** an hourly job requests a crawl for the active sites whose latest crawl completed more than `crawl_interval_hours` ago, or **failed more than 24 hours ago** (or the interval, if shorter): a failing site is not repeated at every round, but it doesn't wait a week either. The periodic jobs (recrawl, reconciliation, clean-up of old versions) are **BullMQ job schedulers** in the `maintenance` queue: they live in Redis, so even with several workers each round runs only once.

`documents` knows neither `ingestion` nor BullMQ: it defines the event and an interface to publish it; `apps/worker` connects it to the `ingestion` queue.

Guarantee: **at-least-once**, with a recovery delay of a few minutes in the rare case of a lost job. It follows that **ingestion is idempotent per `versionId`**: if it finds a version that is already `active` it does nothing, and one left in `ready` is only activated. A version that runs out of retries becomes `failed`, a final state that reconciliation doesn't pick up: no endless loops on a page that can't be processed.

**Rejected alternative: transactional outbox** (the event written in the same transaction, plus a relay to BullMQ). It only covers a loss between the commit and the enqueueing, while reconciliation also covers jobs lost by Redis or left among the failed ones. It also adds a table, a relay and polling.

## 6. Key decisions

| Decision | Outcome | Why |
|---|---|---|
| Data source | crawling the restaurants' sites from a URL | A concrete domain; keeping sites in sync puts versioning and asynchronous ingestion to the test |
| Knowledge | chunks and vectors; the only structured data are the **location cards** (address, cuisine, hours) | Simpler design; the cards serve the questions that compare all the restaurants |
| Who is open | code decides from the cards, not the model, when the question names a day or time in Italian; in other languages the model reads the cards | Even with the right hours in front of it, the model got some restaurants wrong or skipped them |
| Multi-tenancy | **none**: a single guide, roles `admin` and `user` | The content is public; the product doesn't need tenants |
| Runtime | Bun, with no Bun-specific APIs in the code | Speed and native TypeScript; going back to Node.js stays possible |
| Database | Supabase as the platform; API and worker connect directly through the pooler (transaction mode), not with `supabase-js` | Transactions in the modules' code, no HTTP hop in the chat, Data API closed |
| Workers | a process, not a module | The code follows the domain, the deployment follows the process |
| LLM / embeddings / reranker | adapters behind interfaces in `platform/ai` | Interchangeable providers; they are not business logic |
| Chunk ownership | `ingestion` writes, `retrieval` reads in SQL | Hybrid search with filters in a single query |
| Retrieval filters | inside the SQL query | Post-filtering lowers recall |
| Active version | owned by `documents`, activated through `activateVersion` | A single owner applies the life cycle rules |
| Context in the chunks | header with restaurant, page and section before embedding | An isolated chunk doesn't say which restaurant it refers to |
| Chunks | one per section, split over ~400 tokens, no overlap | A question like "which starters do you have?" finds the whole course in one chunk |
| Embedding model | `openai/text-embedding-3-small` through OpenRouter, 1536 dimensions | Cheap, multilingual, below the HNSW index's limit of 2000 dimensions |
| Search | hybrid (vectors + text in OR) with RRF, then rerank with `cohere/rerank-5-pro` | The best variant on the evaluation set; text recovers exact names ("vini"), the reranker fixes the order |
| Chat models | `anthropic/claude-haiku-5.5` for rewriting and answering, configurable | Cheap and fast; a stronger answering model only takes a change of `ANSWER_MODEL` |
| Answer sources | links to the pages under the answer, picked by the system; no citation numbers in the text | Cleaner text; numbers in the history confused the model. Downside: every page given to the model is shown, even those it didn't use |
| PDFs (menus) | transcribed by a multimodal model during ingestion, with no fallback to the raw text | Tested on a long menu: the raw text paired the wrong prices with the dishes. In ingestion and not in the crawl: an error redoes only that PDF, PDFs are processed in parallel, the crawler stays free of models |
| Locations | extracted from the site by a model; the search filters by city | Without the filter, questions about one location got excerpts from the others |
| Reasoning in the answer | `effort: low`; none in the rewrite | Complete lists in exchange for a few seconds of waiting |
| Answer evaluation | code checks + judge model | Code finds what is missing, the judge finds what is invented or contradictory |
| History in the chat | last 6 completed messages; no chunks from previous answers | The rewrite covers follow-ups by searching again; passing old chunks would lengthen the prompt at every turn |
| Chat and conversations | one module, two subfolders | No other consumer today (YAGNI); splitting them later stays easy |
| New version → ingestion | file to storage, transaction with the version, enqueueing after the commit; periodic reconciliation of stuck states | Fewer parts than an outbox and more failures covered; recovery within minutes, acceptable for a guide updated weekly |
| Changing the embedding model | new index in staging, atomic switch of the active index pointer (designed, section 8) | No downtime, no mixed states, immediate rollback |

## 7. Accepted limits

- **Questions with precise constraints:** for a day, lunch, dinner and "now" there are the cards. For an exact time ("aperto dopo le 22", open after 10 pm) the model reads the hours from the cards, with no calculation in code. For **prices** ("sotto i 20 €", under €20) the result is still *best effort*: embeddings don't compare numbers, and if the right chunk isn't among those selected the LLM doesn't see it.
- **Hours the site doesn't give:** the location stays "to be checked". "Dinner only" with no times has no field in the card either; it goes in the note.
- **Content that depends on the date** (e.g. "Today, Thursday: 12:00–16:30" computed by the site's JavaScript): the page's hash changes at every crawl even if the site wasn't edited, so each recrawl creates an extra version. We accept it: it costs little (one page reprocessed per week per site), and filtering these parts could also hide a real change of hours. Seen on the first real site we tested.
- **Content in images** (photographed menus, posters): it doesn't enter the knowledge base. PDF menus do: a multimodal model reads them. Files over 20 MB are skipped.

## 8. Designed but not built yet

- **M6, postponed:** real authentication and roles, managing the sites from an interface (pausing, removing, filling in missing hours by hand). Until then the API is only used locally, with the admin token.
- **Clean-up of the rest:** old versions are deleted every day, but orphan files and the content of missing pages stay.
- **Idempotency-Key:** the table is there, no route uses it.
- **Production database:** a dedicated role for the application and network restrictions (section 1); locally the `postgres` user is used.
- **Changing the embedding model:** the tables allow it (`embedding_indexes`), the procedure doesn't exist. Still to decide: what to do with pages updated **during** the re-indexing, write to both indexes or queue them for the new one?
- **M7, the rest:** metrics and tracing, deployment.

## 9. Known defects (2026-12-23)

- The allergen legend can end up in a different chunk from the dishes.
- For one location there is still a menu from 2024.
- The rewrite sometimes carries over the city from the previous question ("and Taverna 12?" after a restaurant in Chieti becomes "Taverna 12 in Chieti").
- For one restaurant the answer sometimes presents as a WhatsApp number the one the site gives for enquiries.
