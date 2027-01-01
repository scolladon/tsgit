/// <reference lib="dom" />
import { unsupportedOperation } from '../../domain/index.js';

const NO_WEB_LOCKS = 'the browser has no Web Locks';

/** The Web Locks of the origin, which `operation` does not run without. */
export const webLocksFor = (operation: string): LockManager => {
  const locks: LockManager | undefined = navigator.locks;
  if (locks === undefined) throw unsupportedOperation(operation, NO_WEB_LOCKS);
  return locks;
};

/** One file has one leaf name whatever handle leads to it, where a handle does not tell its path.
 *  Folded, because some stores give one file to two spellings. */
export const foldedLeaf = (leaf: string): string =>
  leaf.normalize('NFD').toLowerCase().toUpperCase();
