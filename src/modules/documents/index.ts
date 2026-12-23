/**
 * Public API of the documents module: the downloaded pages, their files and the life cycle of their
 * versions. Other modules and the apps import only from here.
 */
export { markGonePages, markMissingPages } from "./application/mark-missing";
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
  isReady,
  markFailed,
  markReady,
  startProcessing,
  VersionStateError,
} from "./application/version-lifecycle";
