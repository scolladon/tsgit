/// <reference lib="dom" />

/** One step of a clean-up that did not succeed. */
export interface Failure {
  readonly cause: unknown;
  readonly told: string;
}

export const failureOf = (
  step: Promise<void> | undefined,
  told: string,
): Promise<ReadonlyArray<Failure>> =>
  Promise.resolve(step).then(
    () => [],
    (cause: unknown) => [{ cause, told }],
  );

/** What failed of the abort of `writable`, which the engine holds its file for until then. */
export const abortOf = (
  writable: FileSystemWritableFileStream | undefined,
): Promise<ReadonlyArray<Failure>> =>
  failureOf(writable?.abort(), 'its writable could not be aborted');

/** What the caller is told: the fault alone when the clean-up succeeded, else each rejection with
 *  the step it stopped. */
export const faultAfterCleanUp = (
  fault: unknown,
  path: string,
  failures: ReadonlyArray<Failure>,
): unknown => {
  if (failures.length === 0) return fault;
  return new AggregateError(
    [fault, ...failures.map(({ cause }) => cause)],
    [`${path} could not be written`, ...failures.map(({ told }) => told)].join(', and '),
  );
};

/** Runs `fill`, which writes and closes `writable`, and aborts it when that fails: an engine refuses
 *  to move a file whose writable stays open. */
export const abortedOnFault = async <T>(
  writable: FileSystemWritableFileStream,
  path: string,
  fill: () => Promise<T>,
): Promise<T> => {
  try {
    return await fill();
  } catch (fault) {
    throw faultAfterCleanUp(fault, path, await abortOf(writable));
  }
};
