/**
 * API pubblica del modulo documents: le pagine scaricate, i loro file e il ciclo di vita
 * delle versioni. Gli altri moduli e le app importano solo da qui.
 */
export { markMissingPages } from "./application/mark-missing";
export {
  type DocumentVersionFetched,
  noopVersionNotifier,
  type VersionNotifier,
} from "./application/ports";
export { pruneOldVersions, VERSIONS_TO_KEEP } from "./application/prune-versions";
export {
  renotifyStaleVersions,
  STALE_FETCHED_MS,
  STALE_PROCESSING_MS,
} from "./application/reconcile-versions";
export {
  type DocumentsDeps,
  type RegisterVersionInput,
  type RegisterVersionResult,
  registerVersion,
} from "./application/register-version";
export {
  cleanTextKeyOf,
  getVersionToProcess,
  listActiveVersions,
  type VersionToProcess,
} from "./application/version-files";
export {
  activateVersion,
  hasPendingVersions,
  markFailed,
  markReady,
  startProcessing,
  VersionStateError,
} from "./application/version-lifecycle";
