# M1 · Task 3 — Data flow

Stato: **aggiornato a quello che è costruito** (M1–M5 completate, M7 iniziata, M6 rimandata)
Aggiornato: 2026-12-23

Tre scenari, costruiti sulle decisioni del [Task 1](01-backend-architecture.md) e del [Task 2](02-database-design.md).

## Scenario A — L'admin aggiunge un sito

```
Admin ──POST /sources──► API ──tx: Source + CrawlRun(queued)──► Postgres
                          │      dopo il commit ──► coda "crawl" (jobId = crawlRunId)
                          └── 202 Accepted { sourceId }

Worker: crawl ──► robots.txt, sitemap, link interni (stesso dominio)
        per ogni pagina:
          download (browser headless se serve) ──► storage
          documents.registerVersion ──tx: Document + DocumentVersion(fetched)
          dopo il commit ──► coda "ingestion" (jobId = versionId)
Worker: ingestion ──► pulizia ──► chunk + intestazione di contesto ──► embedding ──► activateVersion
Worker: locations, a sito fermo ──► sedi, cucina e orari ──► assegnazione dei chunk alle sedi
Worker: riconciliazione (ogni 5 min) ──► riaccoda CrawlRun `queued` e versioni `fetched`/`processing` bloccate
```

1. `POST /sources` con il nome del ristorante e l'URL del sito (solo ruolo `admin`). Una transazione salva il sito (`active`) e un CrawlRun `queued`; dopo il commit l'API accoda il job di crawl con `jobId = crawlRunId`. L'API risponde subito **`202 Accepted`** con `sourceId` e `crawlRunId`: il crawl è lungo e non lo facciamo aspettare. **Un sito si aggiunge una volta sola:** `site_key` (host senza `www.`, calcolato dal database) è unico, quindi `x.it`, `https://www.x.it/` e `http://x.it/menu` sono lo stesso sito e la seconda richiesta riceve **`409`** con l'id del sito esistente, senza nuovi crawl. Per questo la rotta non usa l'header `Idempotency-Key`: un doppio click o un retry ricevono il 409 con lo stesso id.
2. Il worker prende il job e porta il **CrawlRun** a `running`, legge robots.txt e scopre le pagine da sitemap e link interni, restando sul dominio di partenza e rispettando i limiti di frequenza.
3. Per ogni pagina: download, con browser headless per i siti in JavaScript; file nello storage; poi `documents.registerVersion`, che scrive pagina e versione `fetched` in **una sola transazione**; dopo il commit viene accodata l'ingestion con `jobId = versionId`.
4. L'ingestion di ogni pagina: pulizia del rumore → chunk con intestazione di contesto (ristorante, pagina, sezione) → embedding → `activateVersion`. È **idempotente per `versionId`**: se la versione è già `ready` o `active`, non fa nulla.
5. A fine crawl il CrawlRun diventa `completed` con il conteggio di pagine trovate ed errori. Il sito diventa interrogabile **pagina per pagina**, man mano che le versioni si attivano.
6. Quando il sito è fermo (crawl chiuso, nessuna versione da elaborare) parte il job `locations`: un modello ricava dal testo le **schede delle sedi** (indirizzo, cucina, orari) e i chunk vengono assegnati alla loro sede.

**Job persi:** se l'accodamento fallisce (Redis giù, crash subito dopo il commit) o Redis perde un job, il CrawlRun resta `queued` o la versione resta `fetched`. La **riconciliazione** li trova e li rimette in coda; il `jobId` evita i doppioni.

**Errori:** una pagina che non si scarica non blocca il crawl: viene registrata nel CrawlRun. Un'ingestion fallita va in retry con backoff; dopo l'ultimo tentativo la versione diventa `failed` e il job finisce tra i falliti di BullMQ, consultabili e rilanciabili.

## Scenario B — La chat

```
Utente ──POST /conversations/:id/messages──► API
  1. salva il messaggio utente
  2. riscrittura della domanda (dal secondo messaggio, usa lo storico)
       ──► { query, keywords, properNouns }
  3. città, ristorante, cucina e giorno nominati ──► sedi in cui cercare e schede
     retrieval: hybrid search + RRF + rerank, con i filtri nella query
  4. costruisce il prompt: istruzioni + storico + data, schede, estratti, domanda
  5. risposta in streaming ──SSE──► Utente
  6. salva risposta, richiesta di ricerca, tempi e pagine di origine
```

1. Il client invia la domanda. L'API controlla il token (da M6 anche che la conversazione sia dell'utente), salva il messaggio utente e crea il messaggio di risposta con stato `streaming`.
2. **Sub-agente di riscrittura.** Un modello veloce (`REWRITE_MODEL`, oggi Haiku 5.5 come per la risposta, ma senza ragionamento) riceve lo storico recente e la nuova domanda. Fa una sola cosa: produce la **richiesta di ricerca**, in output strutturato e validato:
   - `query`: la domanda resa autonoma. «E quale costa meno?» diventa, per esempio, «Quale ristorante vegano sui Navigli ha i prezzi più bassi?»;
   - `keywords`: parole chiave per la parte full-text della ricerca ibrida;
   - `properNouns`: nomi propri (ristoranti, zone, piatti), che la ricerca semantica tende a perdere e la full-text trova bene.

   Le istruzioni gli chiedono di **mantenere il soggetto della conversazione** e di scartare il contesto che non serve a cercare. Non cerca e non risponde: niente cicli di ricerca.
   - **Primo messaggio della conversazione:** il sub-agente si salta e si cerca con la domanda così com'è.
   - **Se sfora il suo budget:** si annulla e si cerca con la domanda originale più l'ultimo messaggio dell'utente.
   - La richiesta di ricerca **si salva sul messaggio**: è indispensabile per capire, in debug e in valutazione (M7), perché il retrieval ha trovato certi chunk.

   Alternativa scartata: far scrivere la query al modello grande con il tool calling. Costa due chiamate del modello grande per domanda e lascia all'LLM la scelta se cercare, mentre noi cerchiamo sempre.
3. **Retrieval** sulla richiesta di ricerca: dense sulla `query`, sparse su `query` + `keywords` + `properNouns`, fusione RRF, reranking. Prima il codice guarda se la domanda nomina una città, un ristorante, un tipo di cucina o un giorno: decide in quali sedi cercare, quanti estratti prendere per ristorante e quali schede dare al modello, già divise in aperte, da verificare e chiuse. Filtri dentro la query: versione attiva, pagina non eliminata, sito attivo, indice di embedding attivo.
4. **Prompt:** istruzioni versionate, ultimi 6 messaggi, poi data e ora, schede, estratti con ristorante e sede, e la domanda (nei follow-up anche riscritta). L'LLM deve rispondere **solo** da schede ed estratti; se non bastano, lo dice. Niente numeri né URL: le citazioni `[n]` previste all'inizio sono state tolte in M5.
5. **Streaming SSE** verso il client, token per token. Non si scrive ogni token nel DB: la risposta si accumula in memoria e si salva alla fine.
6. A fine generazione si salvano il testo, lo stato `completed`, la richiesta di ricerca, prompt e modelli usati, il consumo di token, i **tempi di ogni passo** e le **pagine di origine**: quelle degli estratti dati al modello, nessuna se ha risposto che non trova l'informazione.

### Budget di latenza: 3 secondi al primo token
**Obiettivo iniziale:** il primo token arriva all'utente **entro 3 secondi** dall'invio della domanda.

**Oggi non è rispettato:** 3,5 s in mediana, 7,0 s al 95° percentile (2026-12-23). In M5 l'utente ha scelto un breve ragionamento prima della risposta, perché gli elenchi escono completi.

Il percorso critico è:

```
sub-agente di riscrittura → embedding della query → hybrid search + RRF → reranking → primo token del modello grande
```

- **Ogni passo ha un budget e un piano B se lo sfora:**
  - riscrittura → si cerca con la domanda originale più l'ultimo messaggio;
  - reranking → si fa su meno candidati, o si salta e si usa l'ordine della RRF;
  - gli altri passi (embedding, ricerca) non hanno un ripiego sensato: vanno resi veloci, non aggirati.
- **Limiti fissati misurando:** riscrittura 2,5 s, reranking 2 s.
- **I tempi di ogni passo si salvano sul messaggio.** Servono a vedere quale passo sfora ; `eval:chat` ne riporta mediana e 95° percentile.

### Disconnessione del client a metà risposta
- **Si interrompe la generazione:** alla chiusura della connessione la richiesta all'LLM viene annullata. Non paghiamo token che nessuno leggerà.
- **Si salva quello che c'è:** il testo generato fino a quel momento, con stato **`interrupted`** e le sue pagine di origine. Riaprendo la conversazione l'utente vede la risposta troncata, segnalata come interrotta.
- **Crash del server** (diverso dalla disconnessione del client): il messaggio resterebbe `streaming` per sempre. Un job periodico marca come `failed` i messaggi in `streaming` da più di qualche minuto.

## Scenario C — Il ristorante aggiorna il sito

1. Parte la **ri-scansione periodica** del sito: un job BullMQ ogni ora trova i siti il cui ultimo crawl è più vecchio di `crawl_interval_hours` (o fallito da più di 24 ore) e chiede un nuovo CrawlRun.
2. Per ogni pagina si confronta l'**hash del testo visibile** (dei byte per i PDF) con quello dell'ultima versione non fallita:
   - **uguale:** si aggiorna solo `last_seen_at`; nessuna versione, nessuna ingestion, nessun costo di embedding;
   - **diverso:** nasce la v2 e parte l'ingestion. Mentre lavora, `active_version_id` punta ancora alla v1, quindi **il retrieval vede solo i chunk della v1**;
   - **pagina nuova:** come nello Scenario A;
   - **pagina sparita:** viene marcata come eliminata ed esce subito dal retrieval, ma solo se il crawl era completo; i contenuti si conservano.
3. A ingestion completata, `activateVersion` sposta il puntatore alla v2 e marca la v1 `superseded`, **in una transazione**.

**Perché non vediamo mai chunk di versioni diverse:** il retrieval è una singola query che prende solo i chunk con `version_id = active_version_id`. Una query vede il database a un istante preciso, quindi trova o tutta la v1 o tutta la v2, mai un mix.

**Se l'ingestion della v2 fallisce** resta attiva la v1: l'informazione è vecchia, ma la ricerca non si rompe. Il fallimento è visibile nel CrawlRun e tra i job falliti.

## Decisioni

| Decisione | Esito | Perché |
|---|---|---|
| Aggiunta di un sito | `202 Accepted` + crawl asincrono, accodato dopo il commit | Il crawl è lungo; un job perso lo recupera la riconciliazione |
| Follow-up | **sub-agente di riscrittura** con modello piccolo: query autonoma + keyword + nomi propri | Il retrieval non ha memoria della conversazione; un modello piccolo costa meno latenza del modello grande in tool calling |
| Richiesta di ricerca | salvata sul messaggio | Debug e valutazione del retrieval |
| Latenza | obiettivo 3 s al primo token, oggi superato (3,5 s in mediana); piano B per riscrittura e reranking; tempi salvati sul messaggio | Scelta dell'utente: risposte complete prima che veloci; i passi lenti si vedono e si misurano |
| Salvataggio della risposta | in memoria durante lo streaming, scritta alla fine | Niente scritture per ogni token |
| Disconnessione del client | generazione interrotta, testo parziale salvato come `interrupted` | Niente token sprecati; l'utente ritrova cosa ha letto |
| Crash del server durante lo streaming | job che marca `failed` i messaggi `streaming` scaduti | Nessun messaggio bloccato per sempre |
| Pagina invariata al ri-crawl | nessuna nuova versione | Niente costi di embedding inutili |

## Punti chiusi in M5

- **Chunk della risposta precedente:** non si ripassano all'LLM. La riscrittura rifà la ricerca.
- **Storico:** ultimi 6 messaggi completati, sia per la riscrittura sia per la risposta.
- **Confronti tra ristoranti:** una sola ricerca, con al massimo 3 estratti per ristorante e le schede di tutte le sedi. Le ricerche in parallelo non sono servite.
