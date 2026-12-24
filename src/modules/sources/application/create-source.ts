import type { Db } from "@platform/db/client";
import { isUniqueViolation } from "@platform/db/errors";
import { eq } from "drizzle-orm";
import { validatePatterns } from "../domain/crawl-rules";
import { isInternalUrl } from "../domain/public-address";
import { normalizeUrl, siteKey } from "../domain/url";
import { crawlRuns, sources } from "../infra/schema";
import type { CrawlQueue } from "./ports";

export class InvalidSourceError extends Error {}

/** The site is already there (even if written differently, e.g. with or without `www.`). */
export class SourceAlreadyExistsError extends Error {
  constructor(readonly sourceId: string) {
    super(`Il sito esiste già (${sourceId})`);
  }
}

export interface CreateSourceInput {
  restaurantName: string;
  rootUrl: string;
  excludePatterns?: string[];
  includePatterns?: string[];
  crawlIntervalHours?: number;
  createdBy?: string | null;
}

export interface CreateSourceDeps {
  db: Db;
  queue: CrawlQueue;
  onWarning?: (message: string, error: unknown) => void;
}

export interface CreateSourceResult {
  sourceId: string;
  crawlRunId: string;
}

async function findBySiteKey(db: Db, key: string) {
  const [existing] = await db
    .select({ id: sources.id })
    .from(sources)
    .where(eq(sources.siteKey, key))
    .limit(1);
  return existing;
}

/**
 * Adds a site and requests its first crawl: one transaction saves the site and the `queued`
 * CrawlRun, and the job is queued after the commit. If enqueueing fails the CrawlRun stays `queued`
 * and reconciliation recovers it.
 */
export async function createSource(
  deps: CreateSourceDeps,
  input: CreateSourceInput,
): Promise<CreateSourceResult> {
  // A domain written without a scheme (`trattoria.it`) is taken as https.
  const raw = input.rootUrl.trim();
  const rootUrl = normalizeUrl(/^[a-z][a-z\d+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  if (!rootUrl) throw new InvalidSourceError("rootUrl deve essere un URL http o https");
  if (isInternalUrl(rootUrl)) throw new InvalidSourceError("rootUrl deve essere un sito pubblico");
  const restaurantName = input.restaurantName.trim();
  if (!restaurantName) throw new InvalidSourceError("restaurantName è obbligatorio");
  const excludePatterns = input.excludePatterns ?? [];
  const includePatterns = input.includePatterns ?? [];
  try {
    validatePatterns(excludePatterns);
    validatePatterns(includePatterns);
  } catch (error) {
    throw new InvalidSourceError((error as Error).message);
  }

  // Quick check for the common case; the unique constraint covers simultaneous requests.
  const key = siteKey(rootUrl);
  const existing = await findBySiteKey(deps.db, key);
  if (existing) throw new SourceAlreadyExistsError(existing.id);

  let result: CreateSourceResult;
  try {
    result = await deps.db.transaction(async (tx) => {
      const [source] = await tx
        .insert(sources)
        .values({
          restaurantName,
          rootUrl,
          excludePatterns,
          includePatterns,
          createdBy: input.createdBy ?? null,
          ...(input.crawlIntervalHours ? { crawlIntervalHours: input.crawlIntervalHours } : {}),
        })
        .returning({ id: sources.id });
      if (!source) throw new Error("sito non creato");
      const [run] = await tx
        .insert(crawlRuns)
        .values({ sourceId: source.id, status: "queued" })
        .returning({ id: crawlRuns.id });
      if (!run) throw new Error("crawl run non creato");
      return { sourceId: source.id, crawlRunId: run.id };
    });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const concurrent = await findBySiteKey(deps.db, key);
    if (!concurrent) throw error;
    throw new SourceAlreadyExistsError(concurrent.id);
  }

  await deps.queue
    .enqueueCrawl({ crawlRunId: result.crawlRunId })
    .catch((error) => deps.onWarning?.("accodamento del crawl fallito", error));
  return result;
}
