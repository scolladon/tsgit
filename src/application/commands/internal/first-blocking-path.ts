import type { WouldOverwriteClasses } from '../../../domain/commands/error.js';
import { comparePaths } from '../../../domain/diff/index.js';
import { TsgitError } from '../../../domain/error.js';

/**
 * Narrows a refusal to the single path git names: the earliest blocking path, local change or
 * untracked. Both arrays arrive already sorted by `comparePaths` from every CHECKOUT_OVERWRITE_DIRTY throw site.
 */
export const firstBlockingPath = ({
  localChanges,
  untracked,
}: WouldOverwriteClasses): WouldOverwriteClasses => {
  const earliestLocal = localChanges.slice(0, 1);
  const earliestUntracked = untracked.slice(0, 1);
  const [firstLocal] = earliestLocal;
  const [firstUntracked] = earliestUntracked;
  const localLeads =
    firstLocal !== undefined &&
    // Stryker disable next-line EqualityOperator: equivalent — a path is probed once and lands in one class, so a path is never both first local and first untracked and the tie `<=` adds is unreachable.
    (firstUntracked === undefined || comparePaths(firstLocal, firstUntracked) < 0);
  return localLeads
    ? { localChanges: earliestLocal, untracked: [] }
    : { localChanges: [], untracked: earliestUntracked };
};

/** Runs a materialise and turns its every-path overwrite refusal into the single-path one. */
export const narrowedToFirstPath = async <T>(
  run: () => Promise<T>,
  raise: (classes: WouldOverwriteClasses) => TsgitError,
): Promise<T> => {
  try {
    return await run();
  } catch (err) {
    throw err instanceof TsgitError && err.data.code === 'CHECKOUT_OVERWRITE_DIRTY'
      ? raise(firstBlockingPath(err.data))
      : err;
  }
};
