/// <reference lib="dom" />
import { unsupportedOperation } from '../../domain/index.js';

const NO_WEB_LOCKS = 'the browser has no Web Locks';

/** The Web Locks of the origin, which `operation` does not run without. */
export const webLocksFor = (operation: string): LockManager => {
  const locks: LockManager | undefined = navigator.locks;
  if (locks === undefined) throw unsupportedOperation(operation, NO_WEB_LOCKS);
  return locks;
};

/** The stores keep this character for each surrogate that stands alone. */
const KEPT_FOR_A_LONE_SURROGATE = '\ufffd';

/** One file has one leaf name whatever handle leads to it, where a handle does not tell its path.
 *  Folded, because some stores give one file to two spellings. */
export const foldedLeaf = (leaf: string): string =>
  leaf
    .replace(/\p{Cs}/gu, KEPT_FOR_A_LONE_SURROGATE)
    .normalize('NFD')
    .toLowerCase()
    .toUpperCase();
