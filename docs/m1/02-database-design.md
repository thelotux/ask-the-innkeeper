# M1 · Task 2 — Database design

Stato: **aggiornato a quello che è costruito** (M1–M5 completate, M7 iniziata, M6 rimandata)
Aggiornato: 2026-12-23

Entità, attributi chiave, relazioni e vincoli. Lo schema esatto è negli `infra/schema.ts` dei moduli e nelle migrazioni in `drizzle/`.
La proprietà delle tabelle segue il [Task 1](01-backend-architecture.md): ogni modulo scrive solo sulle proprie.
Non c'è multi-tenancy: c'è un'unica guida ai ristoranti.

## 1. Diagramma

```mermaid
erDiagram
    USER ||--o{ CONVERSATION : avvia
    USER ||--o{ SOURCE : "aggiunge (admin)"

    SOURCE ||--o{ CRAWL_RUN : "è scansionato da"
    SOURCE ||--o{ DOCUMENT : "contiene pagine"
    SOURCE ||--o{ SOURCE_LOCATION : "ha sedi"
    SOURCE_LOCATION |o--o{ CHUNK : "riguarda"
    DOCUMENT ||--o{ DOCUMENT_VERSION : "ha versioni"
    DOCUMENT |o--o| DOCUMENT_VERSION : "versione attiva"
    CRAWL_RUN ||--o{ DOCUMENT_VERSION : "ha prodotto"

    DOCUMENT_VERSION ||--o{ CHUNK : "è divisa in"
    CHUNK ||--o{ CHUNK_EMBEDDING : "ha vettori"
    EMBEDDING_INDEX ||--o{ CHUNK_EMBEDDING : contiene

    CONVERSATION ||--o{ MESSAGE : contiene
    MESSAGE ||--o{ MESSAGE_CITATION : cita
    CHUNK |o--o{ MESSAGE_CITATION : "citato da"
```

## 2. Entità

### `identity`

| Entità | Attributi chiave | Note |
|---|---|---|
| **User** | id, email (unica), name, role, status | Ruoli `admin` (gestisce i siti) e `user` (chat). Tabella vuota fino a M6 |

### `sources`

| Entità | Attributi chiave | Note |
|---|---|---|
| **Source** | id, restaurant_name, root_url (unico), site_key (unica, calcolata), status, crawl_interval_hours, exclude_patterns, include_patterns, last_crawled_at, locations_extracted_at, created_by | Un sito di un ristorante. `site_key` è l'host senza `www.`: `x.it` e `https://www.x.it/` sono lo stesso sito. Stati `active`, `paused`, `removed` (oggi nessuna rotta li cambia). Il retrieval usa solo siti `active` |
| **SourceLocation** | id, source_id, name, city, address (nullable), aliases, cuisine, opening_hours (jsonb, nullable), hours_note (nullable) | Una sede del ristorante, ricavata da un modello dal testo del sito. A ogni estrazione si rifanno tutte, quindi gli id cambiano. `opening_hours` ha i sette giorni, ognuno aperto (con le fasce), chiuso o non indicato: un dato mancante non è un "chiuso". `Source.locations_extracted_at` dice quando |
| **CrawlRun** | id, source_id, status, started_at, finished_at, pages_found, pages_changed, pages_removed, error | Una singola scansione. Stati `queued`, `running`, `completed`, `failed`. Al massimo una `queued` o `running` per sito (indice unico parziale). Serve per osservabilità e debug |

### `documents`

| Entità | Attributi chiave | Note |
|---|---|---|
| **Document** | id, source_id, url (canonico), title, active_version_id (nullable), last_seen_at, deleted_at | Una **pagina** del sito (o un file collegato, es. menu PDF). Unico `(source_id, url)`. `deleted_at` valorizzato quando la pagina sparisce dal sito |
| **DocumentVersion** | id, document_id, source_id, crawl_run_id (nullable), version_number, status, content_hash, storage_key, content_type, http_status, fetched_at, error, activated_at | Unico `(document_id, version_number)`. Stati: `fetched → processing → ready → active → superseded`, oppure `failed`. **Al massimo una versione `active` per pagina** (indice unico parziale). Se una scansione viene eliminata, `crawl_run_id` diventa null: ripulire lo storico delle scansioni non cancella i contenuti |

**Change detection:** a ogni crawl si calcola l'hash del contenuto della pagina. Se è uguale a quello dell'ultima versione non fallita non si crea nulla, si aggiorna solo `last_seen_at`. L'hash è del testo visibile per l'HTML, dei byte per i PDF.

### `ingestion`

| Entità | Attributi chiave | Note |
|---|---|---|
| **EmbeddingIndex** | id, provider, model, dimension, status, activated_at | Stati `building → active → retired`. **Al massimo uno `active`** (vincolo di unicità parziale) |
| **Chunk** | id, source_id, document_id, version_id, location_id (nullable), ordinal, heading, content, context_header, token_count, testo indicizzato FTS | Unico `(version_id, ordinal)`. `context_header` = ristorante + titolo pagina + sezione, anteposto al contenuto prima dell'embedding. `location_id` null = vale per tutto il ristorante |
| **ChunkEmbedding** | chunk_id, embedding_index_id, embedding | PK `(chunk_id, embedding_index_id)`: lo stesso chunk ha un vettore per ogni indice. Il cambio di modello costruisce il nuovo indice accanto al vecchio |

### `chat`

| Entità | Attributi chiave | Note |
|---|---|---|
| **Conversation** | id, user_id (nullable), title, deleted_at | `user_id` resta vuoto fino a M6 |
| **Message** | id, conversation_id, seq, role, content, status, search_request (nullable), prompt_id, prompt_version, models, usage (token), timings, error, completed_at | Unico `(conversation_id, seq)`. Ruoli `user`, `assistant` (`system` tolto in M5: il prompt di sistema è nel codice, versionato). `error` spiega i `failed`. Indice parziale sui messaggi `streaming` per la riconciliazione. Stati `streaming`, `completed`, `interrupted`, `failed`. `search_request` è la richiesta di ricerca: query, keywords, properNouns, sedi a cui si limita, massimo di estratti per ristorante e da dove viene (`rewrite`, `original`, `fallback`). `models` registra i modelli di riscrittura, embedding, rerank e risposta. `timings` sono i millisecondi di ogni passo fino al primo token (vedi Task 3) |
| **MessageCitation** | id, message_id, chunk_id (nullable), marker, url, heading, score | Unico `(message_id, marker)`. `marker` è la posizione dell'estratto nel ranking (fino al prompt v2 era il riferimento `[n]` nel testo; dal v3 il testo non ha numeri e si salvano tutte le pagine date al modello). `url` e `heading` sono copiati al momento della risposta. Se il chunk viene eliminato, `chunk_id` diventa null e la fonte si mostra come "pagina non più disponibile" |

### `platform`

| Entità | Attributi chiave | Note |
|---|---|---|
| **IdempotencyKey** | key PK, user_id, request_hash, response, created_at | Per richieste ripetute con lo stesso header `Idempotency-Key`. **Non ancora usata:** l'aggiunta di un sito non ne ha bisogno (il doppione riceve 409) |

## 3. Decisioni

| # | Decisione | Perché |
|---|---|---|
| 1 | **Nessun tenant**; utente con ruolo `admin` o `user` | Una sola guida con contenuti pubblici |
| 2 | **Documento = pagina** (URL) di un sito; versione = contenuto della pagina a un certo crawl | Il sync dei siti diventa versioning: una pagina cambiata è una nuova versione |
| 3 | **Chunk legati alla versione**, non alla pagina | Lo staging della nuova versione funziona da solo; le citazioni restano verificabili nel tempo |
| 4 | **Chunk e vettori**; di strutturato solo la scheda delle sedi (`source_locations`, aggiunta in M5) | Piatti e prezzi passano dal RAG; le domande che confrontano gli orari di tutti i ristoranti no (vedi Task 1) |
| 5 | `source_id` e `document_id` **denormalizzati sul chunk**, con **FK composta** `(version_id, document_id, source_id)` → DocumentVersion | Il retrieval filtra per sito e versione attiva con meno JOIN. La FK composta rende impossibili combinazioni incoerenti |
| 6 | Citazione con **`chunk_id` nullable, SET NULL all'eliminazione**, e URL copiato | La conversazione resta leggibile e il link alla fonte resta mostrabile |
| 7 | Vettori in tabella separata dal chunk, uno per indice di embedding | Cambio di modello in staging, senza toccare i chunk |

## 4. Vincoli di integrità chiave

- **La versione attiva appartiene alla pagina:** FK composta `(active_version_id, id)` di Document → `(id, document_id)` di DocumentVersion.
- **Coerenza del chunk:** FK composta `(version_id, document_id, source_id)` → DocumentVersion. Per sostenerla, DocumentVersion ha un vincolo unico su `(id, document_id, source_id)`, e a sua volta una FK composta `(document_id, source_id)` → Document.
- **Una pagina per URL in ogni sito:** unico `(source_id, url)` su Document.
- **Un solo indice di embedding attivo:** unicità parziale su `status = 'active'`.

## 5. Come i vincoli servono i flussi

- **Retrieval:** un chunk è candidato se `chunk.version_id = document.active_version_id`, la pagina non è eliminata, il sito è `active` e il vettore appartiene all'indice attivo.
- **Pagina modificata:** il crawl crea la v2 mentre `active_version_id` punta ancora alla v1. L'ingestion produce i chunk della v2, poi `activateVersion` sposta il puntatore in un'unica transazione.
- **Pagina sparita dal sito:** il crawl la marca `deleted_at` e sparisce subito dal retrieval. I contenuti si conservano: se la pagina ricompare torna visibile.
- **Sito rimosso:** con lo stato `removed` sparisce subito dal retrieval. La rotta per farlo e la pulizia dei contenuti arrivano con M6.

## 6. Punti aperti

- **M2 (deciso):** gli URL si normalizzano prima di salvarli (`sources/domain/url.ts`), e l'hash si fa sul testo visibile, perché l'HTML grezzo cambia a ogni visita (token, date, script).
- **M3 (deciso):** `chunk_embeddings.embedding` è `vector(1536)`, con indice HNSW sulla distanza coseno. pgvector ha colonne a dimensione fissa: un modello futuro con un'altra dimensione avrà una tabella sua, creata con la re-indicizzazione.
- **M6:** meccanismo di autenticazione e relative tabelle in `identity`.
