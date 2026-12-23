# Spike — The stack on Bun

Goal: check, before M2, that Fastify, BullMQ, Playwright and Postgres (pgvector) work together on Bun.
Throwaway code: it is not the base of the project.

## How to run it

```bash
docker compose up -d
bun install
bunx playwright install chromium --only-shell
bun run spike.ts
docker compose down
```

## What it checks

`spike.ts` simulates the real crawling flow on a small scale:

1. Postgres with the pgvector extension (cosine distance between two vectors).
2. Fastify serves a page that builds its content **only in JavaScript**, like sites made with Wix and similar tools.
3. Fastify streams over **SSE** (needed for the chat, M5).
4. A Fastify route queues a BullMQ job and responds `202`.
5. A BullMQ worker opens the page with **Playwright** (headless Chromium), waits for the generated content and extracts its text.
6. The text is saved to Postgres, without the navigation bar.

## Result (2026-12-16)

**6/6 checks passed, in 3 consecutive runs.**

| Component | Version |
|---|---|
| Bun | 1.3.5 |
| Fastify | 5.12.10 |
| BullMQ | 6.7.15 (with ioredis) |
| Playwright | 1.66.0 (Chromium headless shell) |
| pg | 8.23.1 |
| Postgres | 17 + pgvector (image `pgvector/pgvector:pg17`) |

The crawl job (enqueueing, opening the page, extracting, saving) took about 0.6 s on the local test page. It is not a measurement of real sites.

## What we learned

- **BullMQ 6 no longer installs `ioredis`:** it is an optional dependency. It must be installed separately and passed as an instance, with `maxRetriesPerRequest: null` (required by Workers). BullMQ also offers an adapter for Bun's native Redis client, but we don't use it: it would be a Bun-specific API.
- **Playwright's browsers must be downloaded** at every version update (`playwright install chromium --only-shell`). The worker's Dockerfile will need this.
- **Character encoding:** Chromium reads a page served without a `charset` as Windows-1252 ("ragù" → "ragÃ¹"). Many real sites declare the wrong charset or none: the crawler will have to handle it (a point for M2).
- **Fastify and SSE:** for streaming, take control of the response with `reply.hijack()` and write to the raw socket. It works on Bun.

## Limits of this test

- The page is local and simple: it doesn't cover real sites, robots.txt, redirects, timeouts or heavy pages.
- A single page and a single worker: it doesn't cover concurrency or Chromium's memory use under load.
- The local Bun is 1.3.5; Playwright says it tests its own test runner on Bun 1.4.3. It is worth updating Bun before starting M2.
