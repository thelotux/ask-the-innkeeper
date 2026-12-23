# RAG Capstone — Production-Ready RAG System

Progetto didattico: una **guida ai ristoranti interrogabile in linguaggio naturale**.
La conoscenza arriva solo dal crawling dei siti dei ristoranti e viene interrogata con un RAG (chunk e vettori, più una scheda per sede con indirizzo, cucina e orari),
con risposte che riportano le pagine da cui vengono. Oggi copre 13 ristoranti (21 sedi).

Stack: TypeScript su Bun, Fastify, Supabase (PostgreSQL + pgvector + FTS, Storage), Drizzle ORM,
Redis + BullMQ, Playwright per il crawling.
Monolite modulare con due processi (API server + worker).

## Milestone

| Milestone | Obiettivo             | Stato                                |
| --------- | --------------------- | ------------------------------------ |
| M1        | System Design         | Completata                           |
| M2        | Document Ingestion    | Completata                           |
| M3        | Chunking & Embeddings | Completata                           |
| M4        | Retrieval             | Completata                           |
| M5        | Chat API              | Completata                           |
| M6        | Knowledge Management  | Rimandata                            |
| M7        | Production Readiness  | In corso: valutazione delle risposte |

## Documenti di design

- [M1 · Task 1 — Backend architecture](docs/m1/01-backend-architecture.md) ✅
- [M1 · Task 2 — Database design](docs/m1/02-database-design.md) ✅
- [M1 · Task 3 — Data flow](docs/m1/03-data-flow.md) ✅
- [Spike — Stack su Bun](spikes/bun-stack/README.md) ✅

## Sviluppo locale

Requisiti: Bun, Docker Desktop in esecuzione.

```bash
bun install
cp .env.example .env
bun run infra:up        # Supabase locale (Postgres, pooler, Storage, Studio) + Redis
bun run db:migrate      # applica le migrazioni in drizzle/
```

Nel file `.env` va inserita la chiave segreta locale di Supabase (`SUPABASE_SECRET_KEY`), che serve al worker per lo storage dei file: si legge con `bunx supabase status -o env` (voce `SECRET_KEY`).

Avvio dei due processi, ciascuno nel suo terminale:

```bash
bun run dev:api
```

```bash
bun run dev:worker
```

Per chiedere il crawl di un sito da riga di comando (lo aggiunge se non c'è, altrimenti lo riscansiona): con il worker avviato,

```bash
bun run request-crawl https://www.ristorante.it "Nome del ristorante"
```

Il worker scarica le pagine, le salva come versioni e le pulisce in Markdown (file `.md` accanto all'originale nel bucket `pages`); poi divide il Markdown in chunk per sezione, calcola gli embedding con OpenRouter (`openai/text-embedding-3-small`) e attiva la versione. I menu in PDF li trascrive un modello. A sito finito, un modello ricava le sedi con indirizzo, cucina e orari. Serve `OPENROUTER_API_KEY` nel `.env` (vedi `.env.example`): senza, il worker non parte. Per vedere solo cosa prenderebbe il crawler, senza database né code: `bun run crawl <url>`.

Per provare la ricerca e per confrontare le strategie sul set di valutazione (chiamate vere a OpenRouter):

```bash
bun run search "che vini avete?"     # --strategy dense|sparse|hybrid|hybrid-rerank, --top 10
bun run reindex --all --dry-run        # che cosa cambierebbe rielaborando le pagine salvate (senza --dry-run lo fa)
bun run extract-locations --all       # rifà le sedi dei ristoranti (il worker lo fa da solo)
bun run eval:retrieval --details      # @1, @3, @10, MRR per strategia
bun run eval:chat                     # risposte della chat: 49 casi × 3, ~2 minuti, ~1 $ (il giudice)
bun run eval:chat --only elenchi --runs 1 --no-judge   # un gruppo di casi, solo i controlli del codice
```

Per chattare dal browser, con l'API avviata (`bun src/apps/api/main.ts`), apri <http://127.0.0.1:3000/chat>, inserisci il token admin del `.env` (`ADMIN_API_TOKEN`) e salvalo. Sotto ogni risposta, "Da:" elenca le pagine del sito da cui viene e "Diagnosi" mostra la ricerca fatta (domanda originale, riscritta o ripiego), gli estratti dati al modello e i tempi di ogni passo. "Ferma" interrompe la risposta, che resta salvata come interrotta. La pagina è solo per i test in locale fino a M6: il token resta nel `localStorage` del browser.

Oppure da terminale, con l'API avviata (`bun src/apps/api/main.ts`), con il token admin del `.env` (la risposta arriva come eventi SSE `start`, `sources`, `delta`, `done`):

```bash
curl -s -X POST -H "authorization: Bearer $ADMIN_API_TOKEN" http://127.0.0.1:3000/conversations
curl -N -X POST -H "authorization: Bearer $ADMIN_API_TOKEN" -H 'content-type: application/json' \
  --data '{"question":"quali sono gli antipasti?"}' http://127.0.0.1:3000/conversations/<id>/messages
```

Controlli (gli stessi da far girare in CI):

```bash
bun run check           # typecheck + lint + confini tra moduli + test
```

Altri comandi:

| Comando               | Cosa fa                                                          |
| --------------------- | ---------------------------------------------------------------- |
| `bun run db:generate` | genera una migrazione dagli schemi Drizzle (da rileggere sempre) |
| `bun run db:custom`   | crea una migrazione SQL vuota, da scrivere a mano                |
| `bun run db:studio`   | Drizzle Studio per consultare i dati                             |
| `bun run infra:down`  | ferma Redis e Supabase                                           |

Endpoint utili in locale:

- API: `http://127.0.0.1:3000/health/live`, `/health/ready`
- Aggiungere un sito: `POST http://127.0.0.1:3000/sources` con il token admin di `.env` (`ADMIN_API_TOKEN`, generato con `openssl rand -hex 32`):

  ```bash
  curl -X POST http://127.0.0.1:3000/sources -H "authorization: Bearer $ADMIN_API_TOKEN" -H 'content-type: application/json' -d '{"restaurantName":"Da Mario","rootUrl":"damario.it"}'
  ```

  Risponde `202` con `sourceId` e `crawlRunId`; `409` con l'id esistente se il sito c'è già
- Dashboard delle code (Bull Board): `http://127.0.0.1:3000/admin/queues`, con `BULL_BOARD_ENABLED=true`; utente e password sono `BULL_BOARD_USERNAME` e `BULL_BOARD_PASSWORD` in `.env`. Spenta di default e non ammessa in produzione finché non c'è l'autenticazione degli admin (M6)
- Supabase Studio: `http://127.0.0.1:54323`

## Struttura

```
src/
  apps/        # entrypoint: api/ (Fastify), worker/ (BullMQ); eval/ (controlli e giudice delle risposte)
  modules/     # moduli di dominio; ognuno ha il suo schema Drizzle in infra/schema.ts
  platform/    # infrastruttura condivisa: config, db, queue, osservabilità
drizzle/       # migrazioni SQL (generate da drizzle-kit o scritte a mano)
supabase/      # configurazione dello stack locale Supabase
eval/          # domande di valutazione con le risposte attese (ricerca e chat)
scripts/       # comandi da terminale: crawl, ricerca, rielaborazione, valutazione
tests/         # test unitari e d'integrazione (bun test)
```

I confini tra moduli sono verificati da dependency-cruiser (`bun run boundaries`):
un modulo usa un altro modulo solo dal suo `index.ts`; `platform/` non conosce i moduli.
