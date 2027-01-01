/// <reference lib="dom" />
import { unsupportedOperation } from '../../domain/index.js';

const LOCK_NAME_PREFIX = 'tsgit:create:';
const NO_WEB_LOCKS = 'the browser has no Web Locks';

/** One file has one leaf name whatever handle leads to it, where a handle does not tell its path.
 *  Folded, because some stores give one file to two spellings. */
const lockNameOf = (leaf: string): string =>
  LOCK_NAME_PREFIX + leaf.normalize('NFD').toLowerCase().toUpperCase();

/** Runs `create` while no other tab, worker or adapter of this origin creates a file of that name. */
export const underCreateLock = async (leaf: string, create: () => Promise<void>): Promise<void> => {
  const locks: LockManager | undefined = navigator.locks;
  if (locks === undefined) throw unsupportedOperation('writeExclusive', NO_WEB_LOCKS);
  await locks.request(lockNameOf(leaf), create);
};
