/**
 * The event `documents` publishes after saving a new version.
 * `documents` owns the contract but doesn't know who consumes it: `apps/worker` connects the
 * notifier to the ingestion queue.
 */
export interface DocumentVersionFetched {
  versionId: string;
  documentId: string;
  sourceId: string;
}

export interface VersionNotifier {
  versionFetched(event: DocumentVersionFetched): Promise<void>;
}

/** A notifier that does nothing: for scripts and tests that don't use the queues. */
export const noopVersionNotifier: VersionNotifier = {
  async versionFetched() {},
};
