/**
 * Which ref names the files backend has a path for. A port path is a string,
 * and Node writes an escaped byte as U+FFFD: the file of another ref.
 */
import { unsupportedOperation } from '../../../domain/error.js';
import { hasEscapedBytes } from '../../../domain/objects/encoding.js';
import type { RefName } from '../../../domain/objects/object-id.js';

export const hasLoosePath = (name: RefName): boolean => !hasEscapedBytes(name);

/** Refuses when one of `names` has no path; the refusal does not echo it. */
export const assertLoosePaths = (names: ReadonlyArray<RefName>): void => {
  if (names.every(hasLoosePath)) return;
  throw unsupportedOperation('write a loose ref', 'the ref name holds a byte that is not UTF-8');
};
