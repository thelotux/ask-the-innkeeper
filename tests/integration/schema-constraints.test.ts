/**
 * Test d'integrazione: verifica sul database locale (via pooler) i vincoli dello schema
 * decisi nel Task 2. Richiede lo stack locale avviato (`bun run infra:up`) e le migrazioni applicate.
 * Ogni test lavora in una transazione annullata alla fine: il database resta pulito.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { documents, documentVersions } from "../../src/modules/documents/infra/schema";
import { sources } from "../../src/modules/sources/infra/schema";
import { loadEnv } from "../../src/platform/config/env";
import { createDatabase, type Tx } from "../../src/platform/db/client";

const env = loadEnv();
const database = createDatabase({ url: env.DATABASE_URL, maxConnections: 2 });

afterAll(() => database.close());

class Rollback extends Error {}

/** Esegue `fn` in una transazione e la annulla sempre, restituendo l'errore di Postgres se c'è. */
async function inRolledBackTx(fn: (tx: Tx) => Promise<void>): Promise<unknown> {
  try {
    await database.db.transaction(async (tx) => {
      await fn(tx);
      throw new Rollback();
    });
  } catch (error) {
    if (error instanceof Rollback) return undefined;
    return error;
  }
  return undefined;
}

/** Il codice Postgres (SQLSTATE) di un errore, anche se Drizzle lo avvolge in un altro errore. */
function pgCode(error: unknown): string | undefined {
  let current: unknown = error;
  while (current instanceof Error) {
    if ("code" in current && typeof current.code === "string") return current.code;
    current = current.cause;
  }
  return undefined;
}

async function seedPage(tx: Tx, suffix: string) {
  const [source] = await tx
    .insert(sources)
    .values({ restaurantName: `Trattoria ${suffix}`, rootUrl: `https://${suffix}.example` })
    .returning();
  if (!source) throw new Error("source non creato");
  const [page] = await tx
    .insert(documents)
    .values({ sourceId: source.id, url: `https://${suffix}.example/menu` })
    .returning();
  if (!page) throw new Error("pagina non creata");
  return { source, page };
}

function versionOf(page: { id: string; sourceId: string }, number: number) {
  return {
    documentId: page.id,
    sourceId: page.sourceId,
    versionNumber: number,
    contentHash: `hash-${number}`,
    storageKey: `pages/${page.id}/${number}.html`,
    contentType: "text/html",
    httpStatus: 200,
    fetchedAt: new Date(),
  };
}

describe("vincoli dello schema", () => {
  test("al massimo una versione active per pagina", async () => {
    const error = await inRolledBackTx(async (tx) => {
      const { page } = await seedPage(tx, "one-active");
      await tx.insert(documentVersions).values({ ...versionOf(page, 1), status: "active" });
      await tx.insert(documentVersions).values({ ...versionOf(page, 2), status: "active" });
    });
    expect(pgCode(error)).toBe("23505"); // unique_violation
  });

  test("una versione non può dichiarare un sito diverso da quello della sua pagina", async () => {
    const error = await inRolledBackTx(async (tx) => {
      const { page } = await seedPage(tx, "site-a");
      const { source: otherSite } = await seedPage(tx, "site-b");
      await tx.insert(documentVersions).values({ ...versionOf(page, 1), sourceId: otherSite.id });
    });
    expect(pgCode(error)).toBe("23503"); // foreign_key_violation
  });

  test("la versione attiva di una pagina deve appartenere a quella pagina", async () => {
    const error = await inRolledBackTx(async (tx) => {
      const { page } = await seedPage(tx, "page-a");
      const { page: otherPage } = await seedPage(tx, "page-b");
      const [otherVersion] = await tx
        .insert(documentVersions)
        .values(versionOf(otherPage, 1))
        .returning();
      await tx
        .update(documents)
        .set({ activeVersionId: otherVersion?.id })
        .where(eq(documents.id, page.id));
    });
    expect(pgCode(error)).toBe("23503"); // foreign_key_violation
  });

  test("il caso valido passa: versione propria attivata", async () => {
    const error = await inRolledBackTx(async (tx) => {
      const { page } = await seedPage(tx, "valid");
      const [version] = await tx
        .insert(documentVersions)
        .values({ ...versionOf(page, 1), status: "active" })
        .returning();
      await tx
        .update(documents)
        .set({ activeVersionId: version?.id })
        .where(eq(documents.id, page.id));
    });
    expect(error).toBeUndefined();
  });
});
