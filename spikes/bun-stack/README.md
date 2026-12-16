# Spike — Stack su Bun

Obiettivo: verificare, prima di M2, che Fastify, BullMQ, Playwright e Postgres (pgvector) funzionino insieme sotto Bun.
Codice usa e getta: non è la base del progetto.

## Come si lancia

```bash
docker compose up -d
bun install
bunx playwright install chromium --only-shell
bun run spike.ts
docker compose down
```

## Cosa verifica

`spike.ts` simula in piccolo il flusso reale del crawling:

1. Postgres con l'estensione pgvector (distanza coseno tra due vettori).
2. Fastify serve una pagina che genera il contenuto **solo in JavaScript**, come i siti fatti con Wix e simili.
3. Fastify fa streaming **SSE** (servirà per la chat, M5).
4. Una route Fastify accoda un job BullMQ e risponde `202`.
5. Un worker BullMQ apre la pagina con **Playwright** (Chromium headless), aspetta il contenuto generato e ne estrae il testo.
6. Il testo viene salvato in Postgres, senza la barra di navigazione.

## Risultato (2026-12-16)

**6/6 controlli superati, su 3 esecuzioni consecutive.**

| Componente | Versione |
|---|---|
| Bun | 1.3.5 |
| Fastify | 5.12.10 |
| BullMQ | 6.7.15 (con ioredis) |
| Playwright | 1.66.0 (Chromium headless shell) |
| pg | 8.23.1 |
| Postgres | 17 + pgvector (immagine `pgvector/pgvector:pg17`) |

Il job di crawl (accodamento, apertura pagina, estrazione, salvataggio) ha impiegato circa 0,6 s sulla pagina di test locale. Non è una misura dei siti reali.

## Cosa abbiamo imparato

- **BullMQ 6 non installa più `ioredis`:** è una dipendenza opzionale. Va installata a parte e passata come istanza, con `maxRetriesPerRequest: null` (richiesto dai Worker). BullMQ offre anche un adattatore per il client Redis nativo di Bun, ma non lo usiamo: sarebbe un'API specifica di Bun.
- **I browser di Playwright vanno scaricati** a ogni aggiornamento di versione (`playwright install chromium --only-shell`). Da prevedere nel Dockerfile del worker.
- **Codifica dei caratteri:** una pagina servita senza `charset` viene letta da Chromium come Windows-1252 ("ragù" → "ragÃ¹"). Molti siti reali dichiarano il charset in modo sbagliato o non lo dichiarano: il crawler dovrà gestirlo (punto per M2).
- **Fastify e SSE:** per lo streaming si prende il controllo della risposta con `reply.hijack()` e si scrive sul socket grezzo. Funziona sotto Bun.

## Limiti di questo test

- La pagina è locale e semplice: non verifica siti reali, robots.txt, redirect, timeout o pagine pesanti.
- Una sola pagina e un solo worker: non verifica la concorrenza né il consumo di memoria di Chromium sotto carico.
- Bun locale è la 1.3.5; Playwright dichiara di testare il proprio test runner su Bun 1.4.3. Conviene aggiornare Bun prima di iniziare M2.
