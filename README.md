# Ask the Innkeeper

> _"Chiedere all'oste se il vino è buono"_: asking the innkeeper whether the wine is good. An Italian saying for a question whose answer you can already guess.

A restaurant guide you can ask in plain language. Like the innkeeper, it only knows what the restaurants say about themselves.

A complete RAG system, from crawling to answer evaluation. It reads restaurant websites, keeps them up to date and answers questions such as "which seafood restaurants are open on Sunday?" **using only what those sites say**, listing the pages behind each answer.

It currently covers 13 Italian restaurants (21 locations, about 190 pages). The sites and the answers are in Italian; questions also work in English. This is a learning project that runs locally and is not production-ready yet (see [Limitations](#limitations)).

**Stack:** TypeScript on Bun, Fastify, Supabase (PostgreSQL with pgvector and full-text search, Storage), Drizzle ORM, Redis and BullMQ, Playwright, models through OpenRouter. A modular monolith with two processes: API and worker.

## How it works

```mermaid
flowchart LR
    subgraph Worker
        A[Website] --> B[Crawl] --> C[Clean to Markdown<br/>PDFs transcribed by a model] --> D[Chunks and embeddings]
        D --> E[Location cards<br/>address, cuisine, hours]
    end
    D --> P[(Postgres + pgvector)]
    E --> P
    subgraph API
        Q[Question] --> R[Rewrite<br/>follow-ups only] --> S[Hybrid search<br/>and reranking] --> T[Streamed answer]
    end
    P --> S
```

Design choices worth a look:

- **A changed page is a new version.** Search keeps using the old one until the new one is fully processed.
- **Lost jobs recover on their own**, thanks to explicit states in the database and a check every 5 minutes.
- **Code works out who is open** from the location cards when a question names a day or time in Italian. In other languages the model reads the hours from the same cards.
- **The crawler can only reach the public internet.** A redirect, a sitemap or a page's JavaScript can't lead it to services on the private network.
- **When a site doesn't say something, the answer admits it** instead of guessing.

### Job queues

```mermaid
flowchart LR
    A([Site added]) --> C[["crawl<br/>one job per site"]]
    C --> I[["ingestion<br/>one job per page"]]
    I --> L[["locations<br/>one job per site"]]
    L --> R([Ready for questions])
```

Each page can be searched as soon as its own ingestion is done; `locations` then adds addresses, cuisine and opening hours. More detail in [Data flow](docs/m1/03-data-flow.md).

| Queue         | What a job does                                               | When                                                                                       |
| ------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `crawl`       | visits a site with a headless browser and saves what changed  | a site is added or due for a new visit                                                     |
| `ingestion`   | cleans a page, splits it into chunks, computes the embeddings | a page is new or has changed                                                               |
| `locations`   | a model extracts addresses, cuisine and opening hours         | all the site's pages are processed                                                         |
| `maintenance` | keeps the other queues and the data in order                  | every 5 minutes: lost jobs; every hour: sites to visit again; every day: old page versions |

## Measured results

| What                                     | Result                              | How                                                         |
| ---------------------------------------- | ----------------------------------- | ----------------------------------------------------------- |
| Correct answers, code checks only        | 146 of 147                          | `eval:chat --no-judge`, 49 cases × 3 (2026-12-23)           |
| Correct answers, code checks and a judge | 138 of 144 (96%)                    | `eval:chat`, 48 cases × 3, before the last fix (2026-12-23) |
| Right excerpt ranked first / in top 3    | 85% / 100%                          | `eval:retrieval`, 20 questions about a single restaurant    |
| Wait for the first text                  | 3.5 s median, 7.0 s 95th percentile | the same 147 answers                                        |

The judge is a stronger model that compares each answer with the source material. The evaluation sets are small and were written by the people who built the system: they catch regressions and are not an independent benchmark.

## Getting started

You need Bun 1.5.0 or later (with 1.3.5 the crawler's browser sometimes hangs at startup), Docker running, and an [OpenRouter](https://openrouter.ai) key with some credit.

1. Install the dependencies and the browser used for crawling:

   ```bash
   bun install
   bunx playwright install chromium --only-shell
   ```

2. Start the local services: Supabase (Postgres, pooler, Storage, Studio) and Redis.

   ```bash
   bun run infra:up
   ```

   Redis only accepts connections from your computer. The Supabase CLI instead opens its ports, with default passwords, to your whole network: on a shared network, use a firewall.

3. Run `cp .env.example .env`, then fill in these values in `.env`:

   | Variable              | Needed by             | Where to get it                                                                      |
   | --------------------- | --------------------- | ------------------------------------------------------------------------------------ |
   | `SUPABASE_SECRET_KEY` | worker, tests         | `bunx supabase status -o env`, entry `SECRET_KEY`                                    |
   | `OPENROUTER_API_KEY`  | worker, chat, search  | openrouter.ai. Without it the worker doesn't start and the API starts without a chat |
   | `ADMIN_API_TOKEN`     | chat, adding websites | `openssl rand -hex 32`                                                               |

4. Create the database tables:

   ```bash
   bun run db:migrate
   ```

5. Start the two processes, each in its own terminal:

   ```bash
   bun run dev:api
   ```

   ```bash
   bun run dev:worker
   ```

The database starts empty, so the next step is to add a restaurant.

## Usage

### Add a restaurant

With the worker running:

```bash
bun run request-crawl https://www.example-restaurant.it "Restaurant name"
```

This adds the site, or crawls it again if it is already there. The worker downloads the pages, cleans them, splits them into chunks, computes the embeddings and makes them searchable. PDF menus are transcribed by a model. Once the whole site is done, a model extracts the locations with their address, cuisine and opening hours.

To see what the crawler would collect, without touching the database or the queues, use `bun run crawl <url>`.

The same can be done over HTTP:

```bash
curl -X POST http://127.0.0.1:3000/sources \
  -H "authorization: Bearer $ADMIN_API_TOKEN" -H 'content-type: application/json' \
  -d '{"restaurantName":"Da Mario","rootUrl":"damario.it"}'
```

It returns `202` with `sourceId` and `crawlRunId`, or `409` with the existing id if the site is already there.

### Chat

With the API running, open <http://127.0.0.1:3000/chat>, enter the `ADMIN_API_TOKEN` from your `.env` and save it. Under each answer, "Da:" lists the pages it comes from, and "Diagnosi" shows the search that was run, the excerpts given to the model and the time taken by each step. The page is meant for local testing only: the token stays in the browser's `localStorage`.

From the terminal, the answer arrives as server-sent events (`start`, `sources`, `delta`, `done`):

```bash
curl -s -X POST -H "authorization: Bearer $ADMIN_API_TOKEN" http://127.0.0.1:3000/conversations
curl -N -X POST -H "authorization: Bearer $ADMIN_API_TOKEN" -H 'content-type: application/json' \
  --data '{"question":"which seafood restaurants are open on Sunday?"}' http://127.0.0.1:3000/conversations/<id>/messages
```

### Search and evaluation

These commands make paid calls to OpenRouter, except `reindex --dry-run`. The restaurants and the questions behind the results above are a local choice and are not in the repository. To evaluate your own, write `eval/chat/cases.local.json` and `eval/retrieval/questions.local.json` (git-ignored) in the format of the examples next to them, which are about an invented restaurant.

```bash
bun run search "which wines do you have?"  # --strategy dense|sparse|hybrid|hybrid-rerank, --top 10
bun run reindex --all --dry-run            # what would change if saved pages were processed again
bun run extract-locations --all            # extract the locations again (the worker does it on its own)
bun run eval:retrieval --details           # @1, @3, @10 and MRR for each search strategy
bun run eval:chat                          # chat answers, 3 times per case (49 cases: about 2 minutes and $1)
bun run eval:chat --only lists --runs 1 --no-judge   # one group of cases, code checks only
```

## Development

Run all the checks with one command. It needs the local services, the browser and `SUPABASE_SECRET_KEY`, and makes no paid calls.

```bash
bun run check           # type check, lint, module boundaries, tests
```

| Command               | What it does                                                      |
| --------------------- | ----------------------------------------------------------------- |
| `bun run db:generate` | generates a migration from the Drizzle schemas (always review it) |
| `bun run db:custom`   | creates an empty SQL migration to write by hand                   |
| `bun run db:studio`   | opens Drizzle Studio to browse the data                           |
| `bun run infra:down`  | stops Redis and Supabase                                          |

Local pages and endpoints:

- Health checks: `http://127.0.0.1:3000/health/live` and `/health/ready`
- Queue dashboard (Bull Board): `http://127.0.0.1:3000/admin/queues`. It is off by default. Set `BULL_BOARD_ENABLED=true`, `BULL_BOARD_USERNAME` and `BULL_BOARD_PASSWORD` to use it. It cannot be enabled in production until admin login exists (M6)
- Supabase Studio: `http://127.0.0.1:54323`

### Project structure

```
src/
  apps/        # entry points: api/ (Fastify), worker/ (BullMQ); eval/ (answer checks and judge)
  modules/     # domain modules, each with its Drizzle schema in infra/schema.ts
  platform/    # shared infrastructure: config, database, queue, storage, AI providers, logging
drizzle/       # SQL migrations, generated by drizzle-kit or written by hand
supabase/      # configuration of the local Supabase stack
eval/          # example evaluation questions with their expected answers (search and chat)
scripts/       # command-line tools: crawl, search, reprocessing, evaluation
tests/         # unit and integration tests (bun test)
```

dependency-cruiser enforces the module boundaries (`bun run boundaries`): a module can use another one only through its `index.ts`, and `platform/` knows nothing about the modules.

[GitHub Actions](.github/workflows/ci.yml) runs the same checks on `main` and on pull requests, with a real Postgres, Storage, Redis and Chromium. The models are fake in the tests, so no OpenRouter key is needed.

## Limitations

- **No login:** a temporary admin token protects the routes. Users and roles come with M6.
- **Local only:** there are no metrics or deployment yet.
- **Answers are only as good as the sites:** if a site has no opening hours or an outdated menu, the answers suffer too.

Sections 7–9 of the [architecture document](docs/m1/01-backend-architecture.md) list what is missing and the known defects.

## Milestones

| Milestone | Goal                  | Status                         |
| --------- | --------------------- | ------------------------------ |
| M1        | System Design         | Done                           |
| M2        | Document Ingestion    | Done                           |
| M3        | Chunking & Embeddings | Done                           |
| M4        | Retrieval             | Done                           |
| M5        | Chat API              | Done                           |
| M6        | Knowledge Management  | Postponed                      |
| M7        | Production Readiness  | In progress: evaluation and CI |

## Design documents

- [Backend architecture](docs/m1/01-backend-architecture.md)
- [Database design](docs/m1/02-database-design.md)
- [Data flow](docs/m1/03-data-flow.md)
- [Spike: the stack on Bun](spikes/bun-stack/README.md)

## License

[MIT](LICENSE)
