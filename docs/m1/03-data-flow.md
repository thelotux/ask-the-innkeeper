# M1 · Task 3 — Data flow

Status: **up to date with what is built** (M1–M5 complete, M7 started, M6 postponed)
Updated: 2026-12-23

Three scenarios, built on the decisions of [Task 1](01-backend-architecture.md) and [Task 2](02-database-design.md).

## Scenario A — The admin adds a site

```
Admin ──POST /sources──► API ──tx: Source + CrawlRun(queued)──► Postgres
                          │      after the commit ──► "crawl" queue (jobId = crawlRunId)
                          └── 202 Accepted { sourceId, crawlRunId }

Worker: crawl ──► robots.txt, sitemaps, internal links (same domain)
        for each page:
          download (headless browser; fetch for PDFs) ──► storage
          documents.registerVersion ──tx: Document + DocumentVersion(fetched)
          after the commit ──► "ingestion" queue (jobId = versionId)
Worker: ingestion ──► cleaning ──► chunks + context header ──► embeddings ──► activateVersion
Worker: locations, once the site is idle ──► locations, cuisine and hours ──► chunks assigned to locations
Worker: reconciliation (every 5 min) ──► requeues `queued` CrawlRuns, stuck `fetched`/`processing`/`ready` versions and missed location extractions
```

1. `POST /sources` with the restaurant's name and the site's URL (`admin` role only). One transaction saves the site (`active`) and a `queued` CrawlRun; after the commit the API queues the crawl job with `jobId = crawlRunId`. The API responds right away with **`202 Accepted`**, `sourceId` and `crawlRunId`: the crawl is long and nobody should wait for it. **A site is added only once:** `site_key` (the host without `www.`, computed by the database) is unique, so `x.it`, `https://www.x.it/` and `http://x.it/menu` are the same site and the second request gets a **`409`** with the existing site's id, with no new crawl. This is why the route doesn't use the `Idempotency-Key` header: a double click or a retry gets the 409 with the same id.
2. The worker takes the job and moves the **CrawlRun** to `running`, reads robots.txt and discovers the pages from the sitemaps and internal links, staying on the starting domain and respecting the rate limits.
3. For each page: download with a headless browser (PDFs with `fetch`); file to storage; then `documents.registerVersion`, which writes the page and the `fetched` version in **a single transaction**; after the commit the ingestion is queued with `jobId = versionId`.
4. Ingestion of each page: noise removal → chunks with a context header (restaurant, page, section) → embeddings → `activateVersion`. It is **idempotent per `versionId`**: if the version is already `active` it does nothing; if it was left in `ready`, it only activates it.
5. At the end of the crawl the CrawlRun becomes `completed`, with the number of pages found and the errors. The site becomes searchable **page by page**, as the versions are activated.
6. When the site is idle (crawl closed, no versions left to process) the `locations` job starts: a model extracts the **location cards** (address, cuisine, hours) from the text, and the chunks are assigned to their location.

**Lost jobs:** if enqueueing fails (Redis down, a crash right after the commit) or Redis loses a job, the CrawlRun stays `queued` or the version stays `fetched`. **Reconciliation** finds them and queues them again; the `jobId` prevents duplicates. It also queues the `locations` job for sites with pages newer than their last extraction.

**Errors:** a page that can't be downloaded doesn't stop the crawl: it is recorded in the CrawlRun. A failed ingestion is retried with backoff; after the last attempt the version becomes `failed` and the job ends up among BullMQ's failed jobs, where it can be inspected and retried.

### Life of a page version

```mermaid
stateDiagram-v2
    direction LR
    [*] --> fetched: page is new or changed
    fetched --> processing
    processing --> ready: chunks and embeddings saved
    ready --> active: searchable
    active --> superseded: a newer version is active
    ready --> superseded: a newer version got there first
    processing --> failed: no attempts left
```

Only `active` versions can be searched, at most one per page. If a new version fails, the old one stays active.

## Scenario B — The chat

```mermaid
flowchart LR
    Q[Question] --> R["Rewrite<br/>follow-ups only"]
    R --> F["Code reads the city,<br/>restaurant, cuisine and day"]
    F --> V["Vector search<br/>top 40"] --> U["Rank fusion"]
    F --> T["Full-text search<br/>top 40"] --> U
    U --> K["Reranking<br/>at most 10 excerpts"] --> W["A model writes<br/>the answer"]
    F -->|"location cards: who is open"| W
    W --> A["Streamed answer<br/>with its source pages"]
```

```
User ──POST /conversations/:id/messages──► API
  1. saves the user's message
  2. rewrites the question (from the second message, using the history)
       ──► { query, keywords, properNouns }
  3. city, restaurant, cuisine and day named ──► locations to search and cards
     retrieval: hybrid search + RRF + rerank, with the filters in the query
  4. builds the prompt: instructions + history + date, cards, excerpts, question
  5. streams the answer ──SSE──► User
  6. saves the answer, search request, timings and source pages
```

1. The client sends the question. The API checks the token (from M6, also that the conversation belongs to the user), saves the user's message and creates the answer message with status `streaming`.
2. **Rewriting the question.** A fast model (`REWRITE_MODEL`, currently Haiku 5.5 as for the answer, but without reasoning) receives the recent history and the new question. It does one thing: it produces the **search request**, as validated structured output:
   - `query`: the question made self-contained. "And which one is cheaper?" becomes, for example, "Which seafood restaurant in Pescara has the lowest prices?";
   - `keywords`: keywords for the full-text part of the hybrid search;
   - `properNouns`: proper nouns (restaurants, areas, dishes), which semantic search tends to miss and full-text search finds well.

   Its instructions ask it to **keep the subject of the conversation** and drop the context that doesn't help the search. It doesn't search and doesn't answer: there are no search loops.
   - **First message of the conversation:** the rewrite is skipped and the search uses the question as it is.
   - **If it exceeds its budget:** it is cancelled and the search uses the original question plus the user's previous question.
   - The search request **is saved on the message**: it is essential to understand, when debugging and evaluating (M7), why retrieval found certain chunks.

   Rejected alternative: letting the answering model write the query through tool calling. It costs two calls to that model per question and leaves it to the LLM to decide whether to search, while we always search.
3. **Retrieval** on the search request: dense on `query`, sparse on `query` + `keywords` + `properNouns`, RRF fusion, reranking. First, code checks whether the question names a city, a restaurant, a cuisine type or a day: this decides which locations to search, how many excerpts to take per restaurant and which cards to give the model, already split into open, to be checked and closed. Filters inside the query: active version, page not deleted, site active, active embedding index.
4. **Prompt:** versioned instructions, the last 6 messages, then date and time, cards, excerpts with restaurant and location, and the question (in follow-ups also the rewritten one). The LLM must answer **only** from the cards and excerpts; if they are not enough, it says so. No numbers or URLs: the `[n]` citations planned at first were removed in M5.
5. **SSE streaming** to the client, token by token. Tokens are not written to the DB one by one: the answer accumulates in memory and is saved at the end.
6. When generation ends, these are saved: the text, the `completed` status, the search request, the prompt and models used, the token usage, the **timings of each step** and the **source pages**: those of the excerpts given to the model, or none if it answered that it can't find the information.

### Latency budget: 3 seconds to the first token
**Initial goal:** the first token reaches the user **within 3 seconds** of sending the question.

**It is not met today:** 3.5 s at the median, 7.0 s at the 95th percentile (2026-12-23). In M5 we added brief reasoning before the answer, because it makes the lists come out complete.

The critical path is:

```
rewrite → query embedding → hybrid search + RRF → reranking → first token of the answer
```

- **The rewrite and the reranking have a time limit and a plan B**, both set by measuring:
  - rewrite, 2.5 s → the search uses the original question plus the user's previous one;
  - reranking, 2 s → it is skipped and the RRF order is used.
- The other steps (embedding, search) have no sensible fallback: they must be made fast, not bypassed.
- **The timings of each step are saved on the message.** They show which step runs over; `eval:chat` reports the median and the 95th percentile.

### Client disconnects halfway through the answer
- **Generation stops:** when the connection closes, the request to the LLM is cancelled. We don't pay for tokens nobody will read.
- **What exists is saved:** the text generated up to that point, with status **`interrupted`** and its source pages. On reopening the conversation the user sees the truncated answer, marked as interrupted.
- **Server crash** (different from a client disconnection): the message would stay `streaming` forever. A periodic job marks as `failed` the messages in `streaming` for more than 5 minutes.

## Scenario C — The restaurant updates its site

1. The site's **periodic recrawl** starts: an hourly BullMQ job finds the sites whose last crawl is older than `crawl_interval_hours` (or failed more than 24 hours ago) and requests a new CrawlRun.
2. For each page, the **hash of the visible text** (of the bytes for PDFs) is compared with that of the last version that has not failed:
   - **same:** only `last_seen_at` is updated; no version, no ingestion, no embedding cost;
   - **different:** v2 is created and ingestion starts. While it works, `active_version_id` still points to v1, so **retrieval only sees v1's chunks**;
   - **new page:** as in Scenario A;
   - **missing page:** it is marked as deleted and leaves retrieval right away, but only if the crawl was complete and no page failed for a temporary error (a 404 or 410 always counts); the content is kept.
3. When ingestion is complete, `activateVersion` moves the pointer to v2 and marks v1 as `superseded`, **in one transaction**. An older version that finishes later never replaces a newer one.

**Why we never see chunks from different versions:** retrieval is a single query that only takes chunks with `version_id = active_version_id`. A query sees the database at one precise instant, so it finds either all of v1 or all of v2, never a mix.

**If v2's ingestion fails** v1 stays active: the information is old, but the search doesn't break. The failure is visible on the version (`failed`, with its error) and among the failed jobs.

## Decisions

| Decision | Outcome | Why |
|---|---|---|
| Adding a site | `202 Accepted` + asynchronous crawl, queued after the commit | The crawl is long; reconciliation recovers a lost job |
| Follow-ups | **rewriting the question** with a short model call: self-contained query + keywords + proper nouns | Retrieval has no memory of the conversation; it takes less time than tool calling |
| Search request | saved on the message | Debugging and evaluating retrieval |
| Latency | goal of 3 s to the first token, currently exceeded (3.5 s at the median); plan B for rewriting and reranking; timings saved on the message | Complete answers before fast ones; slow steps are visible and measured |
| Saving the answer | in memory during streaming, written at the end | No write for each token |
| Client disconnects | generation stopped, partial text saved as `interrupted` | No wasted tokens; the user finds what they had read |
| Model runs out of tokens | partial text saved as `interrupted` | Half a list must not look complete |
| Server crash during streaming | a job marks expired `streaming` messages as `failed` | No message stuck forever |
| Page unchanged at a recrawl | no new version | No needless embedding costs |
| Old versions | a daily job keeps the last 10 per page | Enough to go back or see what changed, without growing forever |

## Points closed in M5

- **Chunks from the previous answer:** they are not passed to the LLM again. The rewrite searches again.
- **History:** the last 6 completed messages, for both the rewrite and the answer.
- **Comparing restaurants:** a single search, with at most 3 excerpts per restaurant and the cards of all the locations. Parallel searches were not needed.
