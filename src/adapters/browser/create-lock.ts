/// <reference lib="dom" />
import { foldedLeaf, webLocksFor } from './web-locks.js';

const LOCK_NAME_PREFIX = 'tsgit:create:';

/** Runs `create` while no other tab, worker or adapter of this origin creates a file of that name. */
export const underCreateLock = async (leaf: string, create: () => Promise<void>): Promise<void> => {
  await webLocksFor('writeExclusive').request(LOCK_NAME_PREFIX + foldedLeaf(leaf), create);
};
