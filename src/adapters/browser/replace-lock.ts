/// <reference lib="dom" />
import { foldedLeaf } from './web-locks.js';

const LOCK_NAME_PREFIX = 'tsgit:replace:';

const lockNameOf = (leaf: string): string => LOCK_NAME_PREFIX + foldedLeaf(leaf);

/** Runs `read` while no tab, worker or adapter of this origin moves a file onto that name. Never
 *  under another lock of that name: a move asked between the two would keep both waiting. */
export const whileNotReplaced = <T>(
  locks: LockManager,
  leaf: string,
  read: () => Promise<T>,
): Promise<T> => locks.request(lockNameOf(leaf), { mode: 'shared' }, read);

/** Runs `move` while no tab, worker or adapter of this origin reads a file of that name. */
export const whileNotRead = (
  locks: LockManager,
  leaf: string,
  move: () => Promise<void>,
): Promise<void> => locks.request(lockNameOf(leaf), move);
