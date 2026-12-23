# M1 · Task 1 — Backend architecture

Stato: **aggiornato a quello che è costruito** (M1–M5 completate, M7 iniziata, M6 rimandata)
Aggiornato: 2026-12-23

## 0. Il prodotto

Una **guida ai ristoranti interrogabile in linguaggio naturale**, per utenti finali. Esempio: «Dove posso mangiare vegano sui Navigli?».

- **Fonte della conoscenza:** i **siti web dei ristoranti**. Un admin inserisce l'URL del sito; il sistema lo scansiona (crawling), ne estrae i contenuti e li tiene aggiornati con ri-scansioni periodiche.
- **Tutto passa dal RAG:** ogni domanda è risolta con una ricerca su chunk e vettori. Piatti, prezzi e servizi restano testo diviso in chunk, con i relativi vettori. **Unica eccezione, aggiunta in M5: le schede delle sedi** (indirizzo, tipi di cucina, orari), ricavate dallo stesso sito: un confronto come «chi è aperto la domenica?» deve guardare tutti i ristoranti, e una ricerca ne riporta solo qualche brano.
- **Niente multi-tenancy:** c'è un'unica guida. Gli utenti hanno due ruoli: **admin** (gestisce i siti) e **utente** (fa chat).
- **Fonti:** sotto ogni risposta ci sono i link alle pagine del sito da cui viene. Le sceglie il sistema, non il modello: nel testo non ci sono numeri di citazione (decisione di M5).

## 1. Forma del sistema

Monolite modulare: **un solo codebase, due processi**.

| Processo | Entrypoint | Cosa fa |
|---|---|---|
| API server | `apps/api` | Avvia Fastify, registra le route dei moduli, gestisce HTTP e SSE |
| Worker | `apps/worker` | Avvia BullMQ e collega i use case dei moduli alle code `crawl`, `ingestion`, `locations` e `maintenance` |
| Evaluation (M7) | `apps/eval` | Controlli e giudice delle risposte; i comandi sono in `scripts/eval-*.ts` |

`workers` **non è un modulo**: è un processo. Il lavoro di un job è un use case del modulo che lo possiede, per esempio `ingestion/application/ingest-version.ts`. Il worker si limita a collegarlo alla sua coda. Se un giorno il worker gira su macchine separate, cambia il deploy e il codice resta com'è.

### Runtime: Bun
Tutti i processi girano su **Bun**, che esegue TypeScript senza build, è compatibile con npm e include un test runner.

**Regola:** niente API specifiche di Bun nel codice applicativo. Usiamo librerie npm standard (Fastify, BullMQ, client Postgres npm), così si può tornare a Node.js senza riscrivere nulla.

Stato del supporto (verificato nelle docs ufficiali, 2026-12-16):
- **BullMQ:** supporto ufficiale per Bun.
- **Fastify:** non dichiarato ufficialmente; si appoggia a `node:http`, che Bun indica come completamente implementato.
- **Playwright** (serve per i siti che generano i contenuti in JavaScript): i requisiti ufficiali elencano solo Node.js; dalla 1.65 il test runner gira su Bun con limitazioni.

**Rischio e via d'uscita:** se il browser headless dà problemi, solo il worker di crawling gira su Node.js; i processi separati lo permettono senza toccare l'architettura.

**Test di prova (2026-12-16): superato.** Fastify, BullMQ (con ioredis), Playwright e Postgres con pgvector funzionano insieme sotto Bun 1.3.5. Dettagli e lezioni in [spikes/bun-stack](../../spikes/bun-stack/README.md).

### Database: Supabase, con connessione diretta
**Supabase è la piattaforma:** Postgres con pgvector e full-text search, migrazioni SQL con la CLI, Storage per i file scaricati, Studio per consultare i dati. In locale la CLI avvia tutto in Docker. Redis resta a parte, per BullMQ.

**API e worker parlano con Postgres direttamente**, con un driver Postgres, **non** con `supabase-js`/PostgREST:
- le operazioni atomiche (`registerVersion`, `activateVersion`, aggiunta di un sito, eliminazioni) sono **transazioni normali nel codice dei moduli**. `supabase-js` non raggruppa più query in una transazione: con PostgREST ognuna diventerebbe una funzione SQL nel database;
- nessun passaggio HTTP in più nel percorso della chat (budget di 3 s al primo token);
- `supabase-js` solo per lo Storage (e per Auth, se lo useremo in M6).

**Pooler in modalità transaction da subito**, anche in locale (`[db.pooler] enabled = true` in `config.toml`), così lo sviluppo si comporta come la produzione:
- ogni container ha un pool piccolo; il pooler condivide poche connessioni reali tra tutti;
- vincoli: niente prepared statement, niente funzionalità di sessione (`LISTEN/NOTIFY`, advisory lock di sessione);
- **le migrazioni usano la connessione diretta**, non il pooler.

**Regola per il worker:** mai tenere aperta una transazione durante il lavoro lento (download con Playwright, chiamate di embedding). Prima il lavoro, poi una transazione breve per salvare.

**Accesso ai dati: Drizzle ORM.**
- Lo **schema è in TypeScript**, ogni modulo ha il suo in `infra/schema.ts`. È l'unica fonte di verità: i tipi derivano direttamente da lì.
- Le **migrazioni le genera `drizzle-kit`** nella cartella `drizzle/` e **vanno sempre rilette**. Quello che Drizzle non esprime (es. i permessi della Data API) si scrive a mano in una migrazione SQL personalizzata.
- La CLI di Supabase serve solo ad avviare lo stack locale, non gestisce le migrazioni: due strumenti di migrazione porterebbero a schema e database disallineati.
- Driver: postgres.js **v3** (quello documentato da Drizzle e Supabase; la v4 cambia la tipizzazione dei parametri), con `prepare: false` per il pooler.
- Gli schemi Drizzle possono importare gli schemi di altri moduli **solo** per dichiarare le foreign key: è l'unica eccezione alla regola dell'`index.ts`, verificata da dependency-cruiser.

**Redis e connessioni "mezze aperte".** Le connessioni Redis con comandi brevi (API, producer delle code) usano un `socketTimeout`: se Redis sparisce dietro un proxy che tiene aperto il socket, il client non riceve mai un errore e resterebbe appeso per sempre. Le connessioni bloccanti dei Worker BullMQ non lo usano, perché per loro un'attesa lunga è normale. I controlli di salute hanno sempre un timeout proprio.

**Sicurezza:**
- **Data API (PostgREST) non usata, quindi chiusa:** niente permessi sulle tabelle per i ruoli `anon`, `authenticated` e `service_role`, né sulle tabelle esistenti né su quelle future. Superficie d'attacco ridotta: il database non è interrogabile via HTTP.
- **Ruolo dedicato per l'applicazione**, con permessi solo sulle tabelle che usa; un ruolo separato, più potente, solo per le migrazioni. Mai il superuser `postgres` a runtime.
- **Restrizioni di rete** sul database in produzione: accesso solo dagli IP dei nostri container. Su Supabase valgono sia per il pooler sia per la connessione diretta.
- Credenziali solo come variabili d'ambiente segrete. Nessuna chiave `service_role` nel codice.

## 2. Struttura delle cartelle

```
src/
  apps/
    api/          # bootstrap Fastify, rotte HTTP (routes/), pagina di prova (web/), Bull Board
    worker/       # bootstrap BullMQ, un file per ogni coda
    eval/         # controlli e giudice delle risposte (M7)
    queues.ts     # code e job: il punto in cui i moduli vengono collegati
  modules/
    identity/     # per ora solo lo schema (M6)
    sources/
    documents/
    ingestion/
    retrieval/
    chat/
  platform/       # infrastruttura condivisa, senza logica di business
    config/       # variabili d'ambiente, validate all'avvio
    db/           # pool Postgres (via pooler Supabase), transazioni
    queue/        # connessione Redis
    storage/      # interfaccia FileStorage + adapter Supabase Storage
    ai/           # interfacce LlmProvider, EmbeddingProvider, RerankProvider, PdfReader + adapter OpenRouter
    http/         # hook di autenticazione
    idempotency/  # solo la tabella, non ancora usata
    observability/# logger
    process/      # chiusura ordinata, timeout
```

Struttura interna di ogni modulo (solo le cartelle che servono):

```
modules/<nome>/
  index.ts        # API pubblica: l'UNICO file importabile da altri moduli
  domain/         # regole pure, senza database né rete
  application/    # use case
  infra/          # schema Drizzle, query SQL, adapter
```

`chat` divide i use case in `conversations/` e `orchestration/` (vedi sotto). Le rotte HTTP e i worker BullMQ stanno in `apps/`: leggono la richiesta o il job e chiamano un use case del modulo.

## 3. Moduli

### `identity`
- **Stato:** rimandato a M6. Esiste solo la tabella `users`, ancora vuota; al suo posto c'è il token admin temporaneo (vedi `sources`).
- **Responsabilità:** autenticazione, utenti e ruoli (`admin`, `user`). Per ogni richiesta risolve il **RequestContext**: `userId` e `role`.
- **Possiede:** users, credenziali.

### `sources`
- **Responsabilità:** i **siti dei ristoranti** da monitorare e il loro **crawling**:
  - scoperta delle pagine del sito (link interni, sitemap), restando sul dominio di partenza;
  - rispetto di robots.txt e limiti di frequenza delle richieste;
  - download delle pagine, con browser headless per i siti in JavaScript, e dei file collegati (menu in PDF);
  - **rilevamento delle modifiche** tramite hash del contenuto: una pagina cambiata diventa una nuova versione, una pagina uguale non produce nulla, una pagina sparita viene eliminata;
  - ri-scansione periodica (job ripetuti BullMQ).
- **Possiede:** sources (i siti), source_locations (le sedi dei ristoranti), crawl_runs (le singole scansioni).
- **Usa:** `documents`, per registrare pagine e nuove versioni.
- **Regole di crawling (decise in M2):**
  - **Playwright per tutte le pagine**, senza tentare prima una richiesta HTTP semplice: un sito ha 5–20 pagine, la velocità non vale una regola fragile per capire quando serve il browser. Immagini, video e font sono bloccati per caricare più in fretta. I PDF si scaricano con `fetch` (Chromium headless non li apre come pagine; il client HTTP di Playwright sotto Bun non si connette ai siti, ECONNREFUSED anche su example.com). I file oltre 20 MB si scartano.
  - **Limiti:** massimo 50 pagine e profondità 3 per sito; al massimo 100 richieste, così un sito pieno di link rotti non impegna il worker all'infinito.
  - **Solo informazioni del ristorante:** esclusioni di default sul percorso (blog, news, archivi dei CMS, date negli URL tranne `/wp-content/uploads/`, aree tecniche, pagine legali come cookie, privacy, termini e condizioni d'uso) e sitemap degli articoli saltate. Ogni sito ha `exclude_patterns` e `include_patterns` modificabili dall'admin; le inclusioni vincono, per riattivare per esempio una sezione news che contiene gli orari.
  - **Buone maniere:** robots.txt secondo RFC 9309 (assente = tutto permesso; irraggiungibile o errore 5xx = niente crawl), una richiesta alla volta per sito con almeno 1 s di pausa (di più se robots.txt lo chiede, fino a 10 s), user-agent `RagCapstoneBot`.
  - **Stesso sito:** `www.x.it` e `x.it` coincidono; i sottodomini (es. `prenota.x.it`) no.
  - **Attese con un limite:** sotto Bun Playwright a volte perde una risposta del browser e resta in attesa per sempre, anche in chiusura (visto su 3 siti su 10; gli stessi siti riprovati da soli funzionano). Ogni pagina ha un tempo massimo di 50 s, poi si riprova una volta con un browser nuovo; la chiusura aspetta al massimo 10 s. Un crawl che non scarica nemmeno una pagina è `failed`.
  - **Impronta del contenuto:** hash del testo visibile per l'HTML, dei byte per i PDF. Le pagine si salvano in UTF-8 qualunque fosse la codifica originale.
  - **Pagine sparite:** solo dopo un crawl completo, non troncato dal limite di pagine e che ha trovato almeno una pagina, altrimenti una pagina non visitata sembrerebbe rimossa. Solo 404 e 410 dicono che una pagina non c'è più: una pagina non scaricata per timeout o errore 5xx resta.
- **Aggiunta di un sito (deciso in M2):** `POST /sources` → `createSource` (vedi Scenario A in 03). Validazioni: URL http(s) (un dominio senza schema si intende in https), regole di crawl compilabili, intervallo di riscansione da 1 ora a 1 anno. Doppioni bloccati dal vincolo unico su `site_key`, anche con richieste simultanee.
- **Autenticazione fino a M6:** un **token admin temporaneo** (`ADMIN_API_TOKEN`, almeno 32 caratteri) mandato come `Authorization: Bearer <token>`. Un hook in `platform/http/auth.ts` risolve il `RequestContext` (`userId`, `role`); le rotte controllano solo il ruolo con `requireRole("admin")`. In M6 cambia solo l'hook. Senza token configurato le rotte admin rispondono sempre 401.
- **Job di crawl (deciso in M2):**
  - `requestCrawl` crea il CrawlRun `queued` e accoda il job con `jobId = crawlRunId`. **Un solo crawl in coda o in corso per sito** (indice unico parziale): una seconda richiesta restituisce quello esistente.
  - `runCrawl` è idempotente: un CrawlRun già `completed` o `failed` non si riesegue.
  - **Errori:** 3 tentativi con attesa crescente (da 1 minuto). Tra un tentativo e l'altro il CrawlRun torna `queued`; all'ultimo diventa `failed` con il messaggio. robots.txt illeggibile fa fallire il crawl senza ritentare: ci riprova la riscansione successiva.
  - **Un Chromium nuovo per ogni crawl**, 2 crawl in parallelo per worker. I gestori dei segnali di Playwright sono disattivati, altrimenti chiuderebbero il processo prima della chiusura ordinata: così il worker, quando riceve SIGTERM, aspetta che il crawl in corso finisca.
  - Le code BullMQ e i loro job sono definiti in `apps/queues.ts`, il punto in cui i moduli vengono collegati: `sources` e `documents` conoscono solo le loro interfacce (`CrawlQueue`, `VersionNotifier`).

### `documents`
- **Responsabilità:** le **pagine** scaricate (un documento = un URL di un sito), il file originale nello storage (HTML o PDF), il **ciclo di vita delle versioni** e l'eliminazione.
- **Possiede:** documents, document_versions.
- **Ciclo di vita di una versione:** `fetched → processing → ready → active → superseded`, con uscita `failed`.
- **API pubblica chiave:**
  - `registerVersion(...)`: salva una nuova versione di una pagina e, **dopo il commit**, notifica l'evento `DocumentVersionFetched`;
  - `activateVersion(versionId)`: l'unico modo per rendere interrogabile una versione. Rifiuta versioni che non sono `ready`. Se attiva la v2, la v1 diventa `superseded` nella stessa transazione.
- **Regole delle versioni (decise in M2):**
  - **Confronto con l'ultima versione non fallita.** Se l'ultima è `failed` e il contenuto è identico, nasce comunque una versione nuova: l'ingestion si ritenta da sola al crawl successivo. Una pagina che fallisce sempre per un motivo stabile (es. PDF corrotto) produce una versione fallita a ogni crawl: con un crawl a settimana è un costo piccolo e visibile.
  - **Si tengono le ultime 10 versioni per pagina.** La pulizia (`pruneOldVersions`, non ancora programmata: vedi sezione 8) cancella righe e file delle più vecchie, ma solo se concluse (`superseded`, `failed`): mai quella attiva né una in elaborazione. Prima le righe, poi i file, così al massimo restano file orfani.
  - **File nello storage:** bucket privato `pages`, chiave `<sourceId>/<versionId>.<html|pdf>`. L'HTML si salva dopo l'esecuzione del JavaScript, in UTF-8.
  - **Due registrazioni della stessa pagina in parallelo** sono serializzate dal lock sulla riga della pagina e dal ricontrollo dell'impronta nella transazione: nasce una sola versione.
  - **Pagine sparite:** `deleted_at` valorizzato, contenuti conservati; la pagina torna visibile se ricompare. Un crawl che non trova nessuna pagina non nasconde nulla, perché è quasi sempre un errore.
  - **Lo storage** è usato solo dal worker: la chiave segreta di Supabase non arriva all'API.

### `ingestion`
- **Responsabilità:** la pipeline asincrona parse → clean → chunk → embed → index:
  - **parse e pulizia:** estrae il testo da HTML e PDF e toglie il rumore (navigazione, footer ripetuti, banner dei cookie, widget di prenotazione), mantenendo titoli e sezioni;
  - **pulizia (decisa in M2):** il risultato è un **Markdown** che conserva titoli, elenchi e tabelle (servono in M3 per dividere i chunk per sezione), salvato nello storage accanto al file originale (`<sourceId>/<versionId>.md`); poi la versione diventa `ready`. Regola semplice, una pagina alla volta:
    - navigazione, header della pagina, banner dei cookie, widget di prenotazione, form, immagini e media si tolgono sempre;
    - **il footer della pagina resta solo nella homepage** (la pagina alla radice del sito): spesso contiene telefono, indirizzo o orari, e così restano una volta sola invece di ripetersi su ogni pagina. Limite: un sito che parte da un sottopercorso (`/it/`) non ha homepage per questa regola;
    - header e footer dentro `main`, `article` o `section` sono contenuto e restano (es. il titolo di una sezione del menu);
    - i link diventano testo semplice, quelli interni alla pagina ("torna su") si tolgono;
    - **i PDF si trascrivono sempre con un modello multimodale** (`PDF_MODEL`, default `anthropic/claude-haiku-5.5`, via OpenRouter con il PDF in ingresso). Il testo estratto direttamente perdeva l'impaginazione: prezzi in colonna staccati dai piatti (e in ordine diverso), titoli in font decorativi illeggibili, colonne mescolate. Il modello riscrive il documento in Markdown: `# Menu`, una sezione `## ` per portata con la categoria standard tra parentesi quando il nome non la dice ("Il buon inizio (antipasti)"), una riga per piatto con prezzo, descrizione e allergeni, e la legenda degli allergeni. Prompt versionato (`pdf-transcription@1`). Se il modello fallisce il job ritenta e alla fine la versione va in `failed`: nessun ripiego sul testo grezzo. Una risposta troncata è un errore. I prezzi trascritti che non compaiono nel testo del PDF finiscono in un avviso nel log, non bloccano: il testo del PDF a volte li spezza ("9l'etto .50 €" per 9,50 €). Prima misura (menu del Zefiro, 12 pagine): 12 chunk, prezzi tutti corretti, ~25 s e ~0,007 $; si rifà solo quando il PDF cambia.
    - **link interni:** si tolgono solo quelli che spostano nella pagina ("torna su", "vai al contenuto"), riconosciuti dal testo. Toglierli tutti faceva sparire i piatti che alcuni siti scrivono dentro `<a href="#">` (47 voci su 201 in un menu).
    - **rielaborazione:** se cambiano le regole di pulizia o di divisione, `bun run reindex <url> | --all` rifà testo, chunk e vettori delle versioni attive dai file salvati, senza crawl; `--dry-run --lines` mostra prima le righe che cambiano. La versione resta attiva e i chunk si sostituiscono in una transazione. I PDF non si ritrascrivono.
    - Una pagina senza testo dopo la pulizia fallisce subito (ritentare non cambierebbe nulla); un errore temporaneo si ritenta 5 volte, poi la versione è `failed`.
  - **chunking (deciso in M3):** un chunk per sezione del Markdown. Una sezione corta unita alla successiva porta con sé il suo titolo in grassetto, così resta cercabile, e anche la sezione che la riceve ripete il suo: senza, un vino della sezione "Calici" finiva nella lista degli antipasti.
    - Una sezione inizia a un titolo di livello 1–3; sul menu sono le portate. Il percorso dei titoli ("Il menù › Antipasti") è il titolo del chunk.
    - I titoli più piccoli (un piatto) restano attaccati ai paragrafi che li seguono: un piatto non si separa dal suo prezzo.
    - Una sezione oltre **~400 token** si divide tra un blocco e l'altro, senza sovrapposizione; ogni pezzo tiene lo stesso titolo. Una sezione sotto ~30 token si unisce alla successiva.
    - I token si stimano dai caratteri (~4 per token): per decidere dove tagliare basta una stima.
  - **contesto nel chunk:** prima dell'embedding a ogni chunk si antepone un'intestazione con il nome del ristorante, il titolo della pagina e la sezione (senza ripetere il titolo della pagina quando la sezione comincia con lo stesso). Senza, un chunk come "Tagliatelle al ragù 14 €" non dice di quale ristorante parla. L'intestazione entra anche nella ricerca testuale (FTS in italiano, colonna generata);
  - **embedding (deciso in M3):** `openai/text-embedding-3-small` via **OpenRouter**, 1536 dimensioni, a gruppi di 64 testi. Le chiamate chiedono solo fornitori che non conservano i dati (`data_collection: "deny"`) e nessun ripiego su altri fornitori, perché vettori di fornitori diversi potrebbero non essere confrontabili. Il modello non distingue domanda e documento;
  - **ordine del job:** testo pulito → chunk → embedding (fuori da ogni transazione, è la parte lenta) → in una transazione breve si sostituiscono chunk e vettori della versione → `ready` → `activateVersion`. Se gli embedding falliscono non resta nulla di scritto e il job si ritenta;
  - **indice attivo:** al primo job si crea l'indice del modello configurato, già `active`. Se l'indice attivo è di un altro modello il job fallisce: cambiare modello è una re-indicizzazione, non si mescolano vettori;
  - gestione degli **indici di embedding** (generazioni) e della re-indicizzazione.
  - **sedi (decise dopo il primo ristorante con più sedi):** un modello (`LOCATION_MODEL`, default Haiku 5.5, prompt `location-extraction@5`) legge il testo già indicizzato del sito, 2.500 caratteri per pagina con la home per prima, e restituisce nome, comune, indirizzo e altri nomi di ogni sede. Costa meno di 0,005 $ per sito.
    - **Quando:** il job `extract` (coda `locations`, `jobId = sourceId`) parte quando il sito è fermo: crawl chiuso e nessuna versione da elaborare. Lo controllano sia il worker del crawl sia quello dell'ingestion, e accoda chi finisce per ultimo. Un crawl senza novità non lo accoda. Per rifarlo a mano: `bun run extract-locations <url> | --all`.
    - **Orari e cucina:** la stessa chiamata ricava i tipi di cucina e gli orari giorno per giorno. I passaggi sugli orari di tutte le pagine vanno in testa al messaggio, perché spesso stanno a piè di pagina, oltre il taglio. Tra pagine che si contraddicono vale la più dettagliata, e l'altra finisce in una nota.
    - **Correzioni nel codice:** il modello non dà sempre lo stesso risultato, quindi due regole non dipendono da lui: il nome di una sede contiene sempre quello del ristorante (`withRestaurantName`), e "pesce" vale solo come cucina principale (`cleanCuisine`).
    - **Perché non Google Places:** con fatturazione nello Spazio economico europeo gli usi ammessi sono un elenco chiuso che non comprende una guida ai ristoranti, e gli orari non si possono salvare (condizioni lette il 2026-12-22). OpenStreetMap ha gli orari solo di 3 dei nostri ristoranti.
    - **A quale sede va un chunk:** si cercano città e altri nomi in URL, titolo della pagina e titolo della sezione, mai nel contenuto. Un altro nome ("Stella Polare") vince sulla città; tra due sedi nella stessa città vince quella senza altri nomi. Nessuna corrispondenza, o più di una: il chunk vale per tutto il ristorante (`location_id` null). Con una sola sede restano tutti null.
    - Sedi e assegnazioni si sostituiscono in una transazione. Se il modello fallisce restano quelle vecchie. Le pagine nuove prendono subito la sede tra quelle note.
    - L'estrazione non è identica a ogni giro: per una sede appena fuori dal comune di cui porta il nome, il comune e l'altro nome si sono scambiati tra due esecuzioni. Il filtro li cerca entrambi, quindi il risultato non cambia.
- **Possiede:** chunks, chunk_embeddings, embedding_indexes.
- **Usa:** `documents` (legge la versione, aggiorna lo stato, chiama `activateVersion`), `sources` (nome del ristorante, sedi), `platform/ai` e `platform/storage`.

### `retrieval`
- **Responsabilità:** dense search (pgvector), sparse search (FTS), hybrid con Reciprocal Rank Fusion, reranking e filtri.
- **Possiede:** nessuna tabella. **Legge** in SQL le tabelle dei chunk di `ingestion`, delle pagine di `documents` e dei siti di `sources`.
- **Filtri sempre applicati dentro la query:** versione attiva, pagina non eliminata, sito attivo, indice di embedding attivo. Opzionale: limitare la ricerca a uno o più siti, o a una o più sedi.
- **Filtro per città:** se la domanda nomina la città o un altro nome di una sede nota (`findMentionedLocations`, confronto a parole intere, senza modello), si cercano solo i ristoranti che hanno quella sede, e di questi solo i chunk di quella sede o validi per tutto il ristorante. Una città senza sedi note non filtra. Un sito di cui non si conoscono le sedi non compare nelle domande per città. Trovata la città, il suo nome si toglie dal testo cercato (`withoutPlaces`), non da quello del reranker: altrimenti le pagine dei contatti passavano davanti ai menu.
- **Come cerca (deciso in M4):**
  1. il vettore della domanda si calcola fuori da ogni transazione;
  2. in una transazione di sola lettura: ricerca per vettori (HNSW, distanza coseno, scansione iterativa `relaxed_order` ed `ef_search` 100 perché i filtri non tolgano risultati) e ricerca testuale in italiano, 40 candidati ciascuna. Nella ricerca testuale le parole della domanda sono in **OR**: in AND una domanda come "quanto costa la pizza fritta?" non troverebbe nulla, perché "costa" non è nel testo;
  3. **Reciprocal Rank Fusion** (k = 60) sulle due classifiche: conta solo la posizione, perché similarità e punteggio testuale non sono confrontabili;
  4. si tolgono i **doppioni**: testi quasi uguali dello stesso sito (contatti e recensioni ripetuti su ogni pagina), tranne quelli di sedi diverse o con numeri diversi;
  5. i primi 20 vanno al **reranker** (`cohere/rerank-5-pro` via OpenRouter, timeout 2 s), che ne restituisce al massimo 10. Se il reranker fallisce si tiene l'ordine della fusione, senza taglio, e si registra un avviso: meglio una risposta un po' meno precisa che nessuna;
  6. **taglio:** all'LLM passano solo i chunk con almeno **metà del punteggio del migliore**. I punteggi del reranker cambiano molto da domanda a domanda (il chunk giusto può valere 0,2 o 0,8), quindi una soglia fissa taglierebbe risposte giuste. Se anche il migliore è sotto **0,15**, il sito non ha la risposta e all'LLM non va nessun chunk: la chat potrà dire che non lo sa. Sul set di valutazione, nelle domande senza risposta il migliore prende 0,008–0,093, in quelle con risposta almeno 0,199;
  7. **limite per ristorante:** se la domanda non nomina un ristorante (`questionScope`, confronto sul nome senza parole come "ristorante" o "trattoria") e riguarda più siti, all'LLM vanno al massimo **3 chunk per ristorante**, e i 10 posti si danno a giri: prima il migliore di ognuno. Il limite vale già per i candidati (4 per ristorante, fino a 32 al reranker): applicato solo alla fine, i siti grandi avrebbero già escluso gli altri. Senza, "Dove posso mangiare a Pescara?" dava 9 chunk su 10 dello stesso sito;
  8. se l'indice attivo è di un modello diverso da quello della domanda, la ricerca si rifiuta: vettori di modelli diversi non sono confrontabili.
- **Valutazione:** `bun run eval:retrieval` fa passare un set fisso di domande (`eval/retrieval/`) e confronta le quattro strategie (solo vettori, solo testo, ibrida, ibrida + rerank) con @1, @3, @10 e MRR. Le metriche si calcolano su quello che andrebbe all'LLM, dopo il taglio. Prima misura (2026-12-18), 20 domande con risposta e 5 senza sul sito della trattoria: ibrida + rerank @1 85%, @3 100%, MRR 0,92, in media 3,1 chunk all'LLM, nessun chunk per 5 domande senza risposta su 5; solo vettori @1 80%, MRR 0,87, sempre 10 chunk; mediana ~0,8 s a domanda. La valutazione cerca solo nel sito del set (`rootUrl`), perché le domande non nominano il ristorante; ripetuta con il filtro per sede (2026-12-22) dà gli stessi numeri. Cercando in tutti e tre i ristoranti @1 scende al 55%: non è un errore della ricerca, a quelle domande rispondono anche gli altri menu. Il set è piccolo e le domande sono state scritte guardando i chunk: i numeri sono un'indicazione, non una misura della qualità.
- **Valutazione delle risposte (M7):** `bun run eval:chat` fa domande vere alla chat (`eval/chat/cases.json`, 49 casi sui 13 ristoranti: fatti, orari, elenchi, confronti, conversazioni, domande senza risposta) e ripete ogni caso 3 volte, perché lo stesso errore può comparire solo in alcune risposte. Una risposta è giusta se passa due esami:
  1. **controlli del codice** (`apps/eval/checks.ts`): cosa deve esserci e cosa no. Trovano gli elenchi incompleti e i ristoranti fuori posto;
  2. **modello giudice** (`apps/eval/judge.ts`, `JUDGE_MODEL`, Sonnet 5.6: più capace di chi risponde): confronta la risposta con lo stesso materiale dato alla chat e segnala dati inventati, contraddizioni e risposte fuori tema. Deve citare le parole esatte della risposta: se la citazione non c'è, la segnalazione si scarta.

  Verifica del giudice (2026-12-23): 10 risposte sbagliate apposta su 10 riconosciute, nessun falso allarme su 10 corrette. Prima misura: 138 risposte giuste su 144 (96%), attesa mediana 2,7 s. Dopo la correzione degli orari (prompt v14): 146 su 147 con i soli controlli del codice; il giudice non è stato rifatto su tutto il set. Servono circa 2 $ di credito libero su OpenRouter: con meno, le chiamate in parallelo vengono rifiutate e il caso risulta "la chat non ha risposto". Le risposte attese vengono dai testi salvati dei siti: se un sito cambia vanno aggiornate.

### `chat`
Un solo modulo, organizzato in due sottocartelle:
- `conversations/`: CRUD di conversazioni e messaggi, storico.
- `orchestration/`: riceve la domanda, chiama il retrieval, costruisce contesto e prompt, fa lo streaming SSE dall'LLM, sceglie le pagine da mostrare come fonti e salva la risposta.
- **Possiede:** conversations, messages, message_citations.
- **Prompt:** template versionati nel repository (`chat/domain/prompts.ts`). Ogni messaggio registra l'id e la versione del prompt usato.
- **Rotte (M5):** `POST /conversations`, `GET /conversations/:id`, `POST /conversations/:id/messages` (risposta in SSE). Fino a M6 servono il token admin temporaneo e `conversations.user_id` resta vuoto: ogni domanda costa chiamate a pagamento, quindi la chat non può essere aperta a chiunque.
- **Schede delle sedi (prompt v9–v14):** nelle domande su più ristoranti il modello riceve la scheda di ogni sede (indirizzo, tipi di cucina, orari dei sette giorni, note), di tutte o solo di quelle della città nominata; se la domanda nomina un ristorante, solo le sue. Riceve anche data e ora, per "stasera". Senza schede "Quali ristoranti di pesce sono aperti la domenica?" non aveva risposta giusta: gli orari non erano tra i 10 estratti. Se la domanda chiede un giorno o un momento ("domenica", "lunedì sera", "adesso") o un tipo di cucina, è il codice a dividere le sedi in aperte, da verificare e chiuse (`askedTime`, `openAt`, `withAskedCuisine`): lasciato al modello, il confronto sbagliava con gli orari giusti davanti. Se si cerca un ristorante per tipo di cucina ("ristoranti di pesce", `asksVenueByCuisine`) anche la ricerca dei testi si limita alle sedi che lo dichiarano: un testo sugli orari di un ristorante abruzzese bastava a farlo comparire tra quelli di pesce. Per un piatto ("chi fa la frittura di pesce?") si cerca ovunque. I chiusi si elencano al modello solo se nessuno è aperto, se il ristorante è uno solo o se si cerca per tipo di cucina (v13): lì sono pochi, mentre in un elenco lungo li confondeva con gli aperti. Chi chiede gli orari senza dire un giorno riceve tutta la settimana, chiusure comprese (v14). Le schede costano circa 130 token a sede: con centinaia di sedi bisognerà filtrarle prima.
- **Sedi nella risposta (prompt v5–v8):** ogni estratto porta la sua sede, e se la domanda nomina una città il modello riceve anche l'elenco delle sedi corrispondenti con l'indirizzo. Senza elenco, "dove mangio a Pescara?" dimenticava le sedi i cui recapiti non erano tra i 10 estratti. Di una sede senza estratti dà solo nome e indirizzo (v6): prima diceva che il sito non era disponibile. Se la risposta riguarda più ristoranti, una riga per ognuno con solo quello che è stato chiesto (v7). Il modello vede solo una parte di ogni sito, quindi non può dire "il sito non indica" né dedurre un no da un dato mancante (v8).
- **Come risponde a una domanda:**
  1. salva la domanda e la risposta vuota in `streaming` (seq consecutivi, lock sulla conversazione);
  2. **riscrittura** (solo dal secondo messaggio): il modello trasforma l'ultima domanda e gli ultimi 6 messaggi in `{query, keywords, properNouns}` con output strutturato. Budget 2,5 s; se sfora o fallisce si cerca con la domanda più l'ultima domanda dell'utente (ripiego). La domanda riscritta serve alla ricerca e arriva anche al modello che risponde, accanto a quella originale: con il solo "e Taverna 12?" dopo una domanda sugli orari rispondeva soltanto per oggi. Le risposte fallite o interrotte non entrano nello storico;
  3. **ricerca** ibrida + rerank: vettori e reranker su `query`, ricerca testuale su query + parole chiave + nomi propri;
  4. **risposta** in streaming: storico recente + messaggio con data e ora, schede delle sedi, estratti (ristorante, sede, intestazione, testo; niente numeri né URL) e domanda. Il prompt chiede di rispondere solo da schede ed estratti, in modo naturale, senza nominare fonti né mettere riferimenti, e di iniziare con "Non trovo questa informazione…" quando mancano. Le risposte nello storico arrivano senza marker: quelle salvate con i prompt v1–v2 li contenevano, e il modello finiva per confrontare numeri vecchi con estratti nuovi. Se la ricerca non trova niente, il modello riceve "Testi dai siti: nessuno";
  5. **fonti:** sono le pagine degli estratti dati al modello, nell'ordine del ranking. Se il modello dice che l'informazione non c'è, o non ha scritto niente, la risposta non ha fonti;
  6. **salvataggio** a fine risposta, in una transazione: testo, stato, richiesta di ricerca, prompt, modelli, token, tempi di ogni passo e fonti (`message_citations`, con `marker` = posizione nel ranking). URL e intestazione si copiano, così la fonte resta leggibile anche dopo che il chunk sparisce (`chunk_id` diventa null).
- **Pagina di prova:** `GET /chat` serve un unico file HTML (`apps/api/web/chat.html`, JavaScript senza build) per chattare dal browser e vedere la diagnosi di ogni risposta. Sta sulla stessa origine dell'API, quindi niente CORS; la pagina è pubblica, le rotte che chiama vogliono il token. Va sostituita da un frontend vero quando servirà.
- **Eventi SSE:** `start` (id dei messaggi) → `sources` (richiesta di ricerca ed estratti dati al modello) → `delta` (pezzi di testo) → `done` (stato, pagine da mostrare come fonti, tempi).
- **Errori:** client disconnesso → la generazione si annulla e si salva il testo fin lì come `interrupted`; errore del modello → `failed` con l'errore salvato; crash dell'API → la riconciliazione (ogni 5 minuti) segna `failed` le risposte ferme in `streaming` da più di 5 minuti.
- **Modelli:** `anthropic/claude-haiku-5.5` sia per la riscrittura sia per la risposta (`REWRITE_MODEL`, `ANSWER_MODEL` nel `.env`), via OpenRouter con `data_collection: deny`. Haiku 5.5 su OpenRouter ragiona per default a livello `medium`; noi lo decidiamo per ogni chiamata. **Riscrittura:** spento (`reasoning: {enabled: false}`), perché ha un budget di 2,5 s. **Risposta:** `effort: low`, con `max_tokens` a 4.000 perché i token di ragionamento contano nel limite (con un limite basso si esaurivano prima di scrivere: risposta vuota). Misure del 22/12/2026 sull'elenco degli antipasti diviso su due pagine: completo 16 volte su 16 contro 34 su 40 senza ragionamento; in cambio il modello comincia a scrivere dopo 2,5–7,5 s invece di ~0,6 s. **Trascrizione dei PDF:** livello predefinito, lì conta la precisione e nessuno aspetta. Una risposta senza testo si salva come `failed`.
- **Tempi attuali (2026-12-23, 147 risposte di `eval:chat`):** primo token dopo 3,5 s in mediana e 7,0 s al 95° percentile; ~2 s per un fatto singolo, ~4,8 s per elenchi e confronti, ~6,7 s nei follow-up. Il budget di 3 s non è rispettato: è il prezzo del ragionamento `low`, accettato dall'utente in cambio di elenchi completi.
- **Tempi prima del ragionamento (2026-12-18, trattoria):** primo token in ~2,3 s alla prima domanda, ~3,4–3,8 s nei follow-up. Pesano la riscrittura strutturata (~1,2–2 s, contro ~0,5 s di una risposta semplice dello stesso modello) e l'embedding della domanda (~0,5–0,9 s).

## 4. Regole del codebase

1. **Un modulo scrive solo sulle proprie tabelle.** Per cambiare lo stato di un altro modulo, ne chiama l'API pubblica (`index.ts`).
2. **Eccezione motivata:** `retrieval` legge direttamente in SQL i chunk, le pagine e i siti, perché la hybrid search con i suoi filtri deve essere un'unica query efficiente. In cambio accettiamo l'accoppiamento allo schema: chi ne è proprietario deve tenerne conto quando lo modifica.
3. **Nessuna dipendenza circolare tra moduli.** Lo verifica dependency-cruiser (`bun run boundaries`, compreso in `bun run check`); una CI non c'è ancora.
4. **`platform/` non conosce i moduli**: dipendono i moduli da `platform`, mai il contrario.
5. **L'LLM vede solo contenuto valido:** versione attiva, pagina non eliminata, sito attivo. La garanzia è strutturale (filtro nella query), non affidata a un controllo successivo.

## 5. Grafo delle dipendenze

```
 chat ──► retrieval ──► sources ──► documents
   │                      ▲  ▲          ▲
   └──────────────────────┘  │          │
                         ingestion ─────┘
```

- `sources → documents` (registra pagine e versioni)
- `ingestion → documents` (stato delle versioni, attivazione), `ingestion → sources` (nome del ristorante, sedi)
- `retrieval → sources` (sedi e città nominate nella domanda); in più legge in SQL le tabelle di `ingestion`, `documents` e `sources`
- `chat → retrieval`, `chat → sources` (giorno e orario chiesti, chi è aperto)
- `identity` non è ancora usato: in M6 lo useranno l'hook di autenticazione e `chat`.

### Come parte l'ingestion senza creare un ciclo
`ingestion` dipende da `documents`. Se fosse `documents` a chiamare `ingestion` quando arriva una nuova versione, avremmo un ciclo.
**Decisione:** `documents` pubblica un evento `DocumentVersionFetched`, di cui possiede il contratto. `ingestion` lo consuma dal worker. `documents` non importa nulla da `ingestion`.

### Nuova versione: accodamento diretto + riconciliazione
Salvare una pagina scaricata tocca tre sistemi (storage, Postgres, Redis), e solo Postgres è transazionale. L'affidabilità la otteniamo con l'ordine delle operazioni e con gli **stati espliciti** delle versioni:

1. **Prima il file nello storage.** Se un passo successivo fallisce resta un file orfano. Un file orfano è innocuo; un record che punta a un file mancante no.
2. **Una sola transazione Postgres** scrive la pagina (se nuova) e la versione (`fetched`, chiave di storage, hash del contenuto). O si salva tutto, o niente.
3. **Dopo il commit**, `documents` notifica l'evento `DocumentVersionFetched` e il job di ingestion viene accodato con `jobId = versionId` (BullMQ scarta i doppioni). Se l'accodamento fallisce si logga e si prosegue: ci pensa il passo 4.
4. **Riconciliazione (soglie decise in M2):** un job periodico ogni 5 minuti.
   - Versioni `fetched` da più di 10 minuti, o `processing` create da più di 30 minuti (l'ingestion dura secondi, minuti con gli embedding): si rinotificano. `startProcessing` accetta di ripartire da `processing`.
   - CrawlRun `queued` da più di 10 minuti: si riaccodano.
   - CrawlRun `running` da più di **1 ora** (un crawl dura al massimo una ventina di minuti): il worker è morto e BullMQ ha rinunciato, quindi diventano `failed`. Senza questo il sito resterebbe bloccato per sempre, perché ammette un solo crawl aperto. Gli aggiornamenti di `runCrawl` valgono solo su un crawl ancora aperto, così un job ancora vivo non riapre un crawl chiuso come bloccato.
   - Riaccodare è sicuro: se il job con lo stesso id è ancora in coda o in corso non succede nulla; se è già concluso (BullMQ tiene i job finiti per qualche giorno e ignorerebbe l'id) lo si rimuove e si accoda di nuovo.

**Riscansione periodica (decisa in M2):** un job ogni ora chiede un crawl per i siti attivi il cui ultimo crawl è concluso da più di `crawl_interval_hours`, oppure è **fallito da più di 24 ore** (o dell'intervallo, se più corto): un sito in errore non si ripete a ogni giro, ma nemmeno aspetta una settimana. I due job periodici sono **job scheduler di BullMQ** nella coda `maintenance`: vivono in Redis, quindi anche con più worker ogni giro parte una volta sola.

`documents` non conosce `ingestion` né BullMQ: definisce l'evento e un'interfaccia per notificarlo; è `apps/worker` a collegarla alla coda `ingestion`.

Garanzia: **at-least-once**, con un ritardo di recupero fino a qualche minuto nel caso raro di un job perso. Di conseguenza **l'ingestion è idempotente per `versionId`**: se trova una versione già `ready`, non fa nulla. Una versione che esaurisce i ritentativi passa a `failed`, stato finale che la riconciliazione non riprende: niente cicli infiniti su una pagina che non si riesce a elaborare.

**Alternativa scartata: transactional outbox** (evento scritto nella stessa transazione, relay verso BullMQ). Copre solo la perdita tra il commit e l'accodamento, mentre la riconciliazione copre anche i job persi da Redis o finiti tra i falliti. In più aggiunge una tabella, un relay e un polling.

## 6. Decisioni chiave

| Decisione | Esito | Perché |
|---|---|---|
| Fonte dei dati | crawling dei siti dei ristoranti a partire da un URL | Dominio concreto; il sync dei siti mette alla prova versioning e ingestion asincrona |
| Conoscenza | chunk e vettori; di strutturato solo le **schede delle sedi** (indirizzo, cucina, orari) | Design più semplice; le schede servono alle domande che confrontano tutti i ristoranti |
| Chi è aperto | lo decide il codice dalle schede, non il modello | Con gli orari giusti davanti il modello sbagliava o saltava qualche ristorante |
| Multi-tenancy | **nessuna**: una sola guida, ruoli `admin` e `user` | I contenuti sono pubblici; i tenant non servono al prodotto |
| Runtime | Bun, senza API specifiche di Bun nel codice | Velocità e TypeScript nativo; resta possibile tornare a Node.js |
| Database | Supabase come piattaforma; API e worker con connessione diretta tramite pooler (transaction), non `supabase-js` | Transazioni nel codice dei moduli, nessun passaggio HTTP nella chat, Data API chiusa |
| Workers | processo, non modulo | Il codice segue il dominio, il deploy segue il processo |
| LLM / embeddings / reranker | adapter dietro interfacce in `platform/ai` | Provider intercambiabili; non sono logica di business |
| Proprietà dei chunk | `ingestion` scrive, `retrieval` legge in SQL | Hybrid search con filtri in un'unica query |
| Filtri del retrieval | dentro la query SQL | Il post-filtering riduce la recall |
| Versione attiva | posseduta da `documents`, attivata via `activateVersion` | Un solo proprietario applica le regole del ciclo di vita |
| Contesto nei chunk | intestazione con ristorante, pagina e sezione prima dell'embedding | Un chunk isolato non dice a quale ristorante si riferisce |
| Chunk | uno per sezione, diviso oltre ~400 token, nessuna sovrapposizione | Una domanda come "che antipasti avete?" trova la portata intera in un chunk |
| Modello di embedding | `openai/text-embedding-3-small` via OpenRouter, 1536 dimensioni | Scelta dell'utente: economico, multilingue, sotto il limite di 2000 dimensioni dell'indice HNSW |
| Ricerca | ibrida (vettori + testo in OR) con RRF, poi rerank `cohere/rerank-5-pro` | Sul set di valutazione è la variante migliore; il testo recupera i nomi precisi ("vini"), il reranker sistema l'ordine |
| Modelli della chat | `anthropic/claude-haiku-5.5` per riscrittura e risposta, configurabili | Scelta dell'utente: economico e veloce; si può passare a un modello più forte per la risposta cambiando `ANSWER_MODEL` |
| Fonti della risposta | link alle pagine sotto la risposta, scelti dal sistema; niente numeri di citazione nel testo | Scelta dell'utente: testo più pulito; i numeri nello storico confondevano il modello. Contro: si mostrano tutte le pagine date al modello, anche quelle che non ha usato |
| PDF (menu) | trascritti da un modello multimodale nell'ingestion, senza ripiego sul testo grezzo | Scelta dell'utente dopo la prova su un menu lungo: il testo grezzo abbinava prezzi sbagliati ai piatti. Nell'ingestion e non nel crawl: un errore rifà solo quel PDF, i PDF si elaborano in parallelo, il crawler resta senza modelli |
| Sedi | ricavate da un modello dal sito; la ricerca filtra per città | Scelta dell'utente. Senza filtro le domande su una sede prendevano estratti delle altre |
| Ragionamento nella risposta | `effort: low`; nessuno nella riscrittura | Scelta dell'utente: elenchi completi in cambio di qualche secondo di attesa |
| Valutazione delle risposte | controlli del codice + modello giudice | Scelta dell'utente: il codice trova quello che manca, il giudice quello che è inventato o si contraddice |
| Storico nella chat | ultimi 6 messaggi completati; nessun chunk delle risposte precedenti | Il follow-up è coperto dalla riscrittura, che rifà la ricerca; ripassare i vecchi chunk allungherebbe il prompt a ogni turno |
| Chat e conversazioni | un modulo, due sottocartelle | Nessun altro consumatore oggi (YAGNI); il taglio resta facile |
| Nuova versione → ingestion | file nello storage, transazione con la versione, accodamento dopo il commit; riconciliazione periodica degli stati bloccati | Meno pezzi dell'outbox e copre più guasti; recupero in minuti, accettabile per una guida aggiornata settimanalmente |
| Cambio modello di embedding | nuovo indice in staging, switch atomico del puntatore all'indice attivo | Niente downtime, niente stati misti, rollback immediato |

## 7. Limiti accettati

- **Domande con vincoli precisi:** per giorno, pranzo, cena e "adesso" ci sono le schede. Per un'ora precisa («aperto dopo le 22») il modello legge gli orari dalle schede, senza un calcolo del codice. Per i **prezzi** («sotto i 20 €») il risultato resta *best effort*: l'embedding non confronta numeri, e se il chunk giusto non entra tra quelli scelti l'LLM non lo vede.
- **Orari che il sito non dà:** la sede resta "da verificare". Anche "solo cena" senza ore non ha un campo nella scheda, sta nella nota.
- **Contenuti che dipendono dalla data** (es. "Oggi, giovedì: 12:00–16:30" calcolato dal JavaScript del sito): l'impronta della pagina cambia a ogni crawl anche se il sito non è stato modificato, quindi nasce una versione in più a ogni riscansione. Lo accettiamo: costa poco (una pagina rielaborata a settimana per sito) e filtrare queste parti rischierebbe di nascondere anche un cambio di orario vero. Visto sul primo sito reale di prova.
- **Contenuti in immagine** (menu fotografati, locandine): non entrano nella conoscenza. I menu in PDF invece sì: li legge un modello multimodale. I file oltre 20 MB si saltano.

## 8. Progettato ma non ancora costruito

- **M6, rimandata:** autenticazione e ruoli veri, gestione dei siti dall'interfaccia (pausa, rimozione, correzione a mano degli orari mancanti). Fino ad allora l'API si usa solo in locale con il token admin.
- **Pulizia:** la cancellazione delle versioni oltre le ultime 10 è scritta (`pruneOldVersions`), ma nessun job periodico la chiama: oggi si tengono tutte. Anche i file orfani e i contenuti delle pagine sparite restano.
- **Idempotency-Key:** la tabella c'è, nessuna rotta la usa.
- **Database in produzione:** ruolo dedicato per l'applicazione e restrizioni di rete (sezione 1); in locale si usa l'utente `postgres`.
- **Cambio di modello di embedding:** le tabelle lo permettono (`embedding_indexes`), la procedura no. Resta da decidere cosa fare delle pagine aggiornate **durante** la re-indicizzazione: scrivere su entrambi gli indici o accodarle per il nuovo?
- **M7, il resto:** CI, metriche e tracing, deploy.

## 9. Difetti noti (2026-12-23)

- Nell'indice di un sito ci sono ancora pagine su privacy, cookie e condizioni di WhatsApp, nonostante l'esclusione delle pagine legali.
- La legenda degli allergeni può finire in un chunk diverso dai piatti.
- Per una sede c'è ancora un menu del 2024.
- La riscrittura a volte trascina la città della domanda precedente ("e Taverna 12?" dopo un ristorante di Chieti diventa "Taverna 12 a Chieti").
- Per un ristorante, a volte la risposta presenta come numero WhatsApp quello che il sito dà per informazioni.
