/**
 * L'evento che `documents` pubblica dopo aver salvato una versione nuova.
 * `documents` ne possiede il contratto ma non sa chi lo consuma: è `apps/worker`
 * a collegare il notificatore alla coda dell'ingestion.
 */
export interface DocumentVersionFetched {
  versionId: string;
  documentId: string;
  sourceId: string;
}

export interface VersionNotifier {
  versionFetched(event: DocumentVersionFetched): Promise<void>;
}

/** Notificatore che non fa nulla: per script e test che non usano le code. */
export const noopVersionNotifier: VersionNotifier = {
  async versionFetched() {},
};
