import { expect } from 'vitest';
import { TsgitError } from '../../../src/domain/error.js';

/** One attempt at a held config lock, no wait. */
export const NO_WAIT = '[core]\n\tconfigLockTimeout = 0\n';

/**
 * What a call refuses with: the data of a tsgit error, or the fault itself. A call that
 * returns fails the test. A function is called here, so that one that throws at once counts.
 */
export const refusalOf = async (
  call: Promise<unknown> | (() => Promise<unknown>),
): Promise<unknown> => {
  try {
    await (typeof call === 'function' ? call() : call);
  } catch (error) {
    return error instanceof TsgitError ? error.data : error;
  }
  return expect.unreachable();
};
