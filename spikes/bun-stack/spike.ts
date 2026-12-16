// Test di prova: Fastify + BullMQ + Playwright + pg sotto Bun.
// Simula in piccolo il flusso reale: una route accoda un "crawl", un worker BullMQ
// apre con Playwright una pagina che genera il contenuto in JavaScript, estrae il testo
// e lo salva in Postgres. Verifica anche lo streaming SSE da Fastify.
import Fastify from "fastify";
import { Queue, QueueEvents, Worker } from "bullmq";
import IORedis from "ioredis";
import { chromium } from "playwright";
import pg from "pg";

const PORT = 3999;
// Da BullMQ 6 ioredis è una dipendenza opzionale: gli passiamo un'istanza esplicita.
// maxRetriesPerRequest: null è richiesto dai Worker (comandi bloccanti).
const redis = new IORedis({ host: "127.0.0.1", port: 6390, maxRetriesPerRequest: null });
const db = new pg.Pool({ connectionString: "postgres://spike:spike@127.0.0.1:5440/spike" });

const results: { check: string; ok: boolean; detail: string }[] = [];
const record = (check: string, ok: boolean, detail: string) => {
  results.push({ check, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${check} — ${detail}`);
};

// ---- Postgres + pgvector ----
await db.query("CREATE EXTENSION IF NOT EXISTS vector");
await db.query("DROP TABLE IF EXISTS spike_pages");
await db.query("CREATE TABLE spike_pages (url text PRIMARY KEY, content text, embedding vector(3))");
const { rows: vecRows } = await db.query(
  "SELECT '[1,0,0]'::vector <=> '[0,1,0]'::vector AS distance"
);
record("pg + pgvector", vecRows[0].distance === 1, `distanza coseno = ${vecRows[0].distance}`);

// ---- Fastify ----
const app = Fastify();

// Pagina che genera il contenuto solo via JavaScript, come i siti Wix & co.
app.get("/ristorante", async (_req, reply) => {
  // Senza charset Chromium legge l'UTF-8 come Windows-1252 ("ragù" → "ragÃ¹").
  reply.type("text/html; charset=utf-8").send(`<!doctype html><html><head><title>Trattoria Spike</title></head>
    <body><nav>Home | Menu | Contatti</nav><main id="app"></main>
    <script>
      setTimeout(() => {
        document.getElementById("app").innerHTML =
          "<h1>Menu</h1><p>Tagliatelle al ragù 14 €</p><p>Risotto ai funghi 16 €</p>";
      }, 200);
    </script></body></html>`);
});

// Streaming SSE grezzo, come servirà per la chat (M5).
app.get("/sse", (req, reply) => {
  reply.hijack();
  reply.raw.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
  let n = 0;
  const timer = setInterval(() => {
    n += 1;
    reply.raw.write(`data: token-${n}\n\n`);
    if (n === 3) {
      clearInterval(timer);
      reply.raw.end();
    }
  }, 50);
  req.raw.on("close", () => clearInterval(timer));
});

const queue = new Queue("crawl", { connection: redis });
await queue.obliterate({ force: true });
const queueEvents = new QueueEvents("crawl", { connection: redis });
await queueEvents.waitUntilReady();

app.post<{ Body: { url: string } }>("/crawl", async (req, reply) => {
  const job = await queue.add("crawl-page", { url: req.body.url }, { jobId: `spike-${Date.now()}` });
  reply.code(202).send({ jobId: job.id });
});

await app.listen({ port: PORT, host: "127.0.0.1" });
const health = await fetch(`http://127.0.0.1:${PORT}/ristorante`);
record("fastify listen", health.status === 200, `GET /ristorante → ${health.status}`);

// ---- SSE ----
const sse = await fetch(`http://127.0.0.1:${PORT}/sse`);
const sseBody = await sse.text();
const events = sseBody.split("\n\n").filter((e) => e.startsWith("data:"));
record(
  "fastify SSE",
  sse.headers.get("content-type") === "text/event-stream" && events.length === 3,
  `${events.length} eventi ricevuti`
);

// ---- BullMQ worker con Playwright ----
const browser = await chromium.launch();
const worker = new Worker(
  "crawl",
  async (job) => {
    const page = await browser.newPage();
    try {
      await page.goto(job.data.url, { waitUntil: "networkidle" });
      await page.waitForSelector("#app h1");
      const title = await page.title();
      const text = await page.locator("main").innerText();
      await db.query("INSERT INTO spike_pages (url, content) VALUES ($1, $2)", [job.data.url, text]);
      return { title, text };
    } finally {
      await page.close();
    }
  },
  { connection: redis }
);

const started = performance.now();
const enqueue = await fetch(`http://127.0.0.1:${PORT}/crawl`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ url: `http://127.0.0.1:${PORT}/ristorante` }),
});
const { jobId } = (await enqueue.json()) as { jobId: string };
record("fastify → BullMQ enqueue", enqueue.status === 202, `202 Accepted, job ${jobId}`);

const job = await queue.getJob(jobId);
const output = (await job!.waitUntilFinished(queueEvents, 30_000)) as { title: string; text: string };
const elapsed = Math.round(performance.now() - started);
record(
  "BullMQ worker + Playwright (contenuto generato in JS)",
  output.title === "Trattoria Spike" && output.text.includes("Tagliatelle al ragù"),
  `titolo "${output.title}", testo estratto in ${elapsed} ms`
);

const { rows: saved } = await db.query("SELECT content FROM spike_pages");
record("salvataggio in Postgres", saved.length === 1 && !saved[0].content.includes("Home | Menu"), `${saved.length} pagina salvata, navigazione esclusa`);

// ---- Chiusura ----
await worker.close();
await queueEvents.close();
await queue.close();
await browser.close();
await app.close();
await db.end();
await redis.quit();

const failed = results.filter((r) => !r.ok);
console.log(`\nBun ${Bun.version}: ${results.length - failed.length}/${results.length} controlli superati`);
process.exit(failed.length === 0 ? 0 : 1);
