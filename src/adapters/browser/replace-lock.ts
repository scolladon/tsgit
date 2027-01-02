/// <reference lib="dom" />
import { foldedLeaf } from './web-locks.js';

const LOCK_NAME_PREFIX = 'tsgit:replace:';

const lockNameOf = (leaf: string): string => LOCK_NAME_PREFIX + foldedLeaf(leaf);

/** Runs `read` while no tab, worker or adapter of this origin changes a file of that name.
 *  Never under another lock of that name: a change asked between the two would keep both
 *  waiting. */
export const whileNotReplaced = <T>(
  locks: LockManager,
  leaf: string,
  read: () => Promise<T>,
): Promise<T> => locks.request(lockNameOf(leaf), { mode: 'shared' }, read);

/** Runs `change` while no tab, worker or adapter of this origin reads or changes a file of one of
 *  those names. Each name is asked once, and in one order for every caller: else two callers could
 *  each hold the name the other waits for. Never under another lock. */
export const whileNotRead = <T>(
  locks: LockManager,
  leaves: ReadonlyArray<string>,
  change: () => Promise<T>,
): Promise<T> => {
  const names = [...new Set(leaves.map(lockNameOf))].sort();
  const underAll = names.reduceRight<() => Promise<T>>(
    (inner, name) => () => locks.request(name, inner),
    change,
  );
  return underAll();
};
