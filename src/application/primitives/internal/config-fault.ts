import { TsgitError } from '../../../domain/error.js';
import type { Context } from '../../../ports/context.js';

/** What git refuses on even where it goes on without the write, and what a caller asked for. */
const STILL_REFUSES: ReadonlySet<string> = new Set([
  'OPERATION_ABORTED',
  'CONFIG_BAD_NUMERIC_VALUE',
]);

const isPassable = (error: unknown): boolean =>
  error instanceof TsgitError && !STILL_REFUSES.has(error.data.code);

/** Runs a config write git goes on without; its fault is logged. An abort and a bad lock timeout still refuse. */
export const warnPastConfigFault = async <T>(
  ctx: Context,
  message: string,
  write: () => Promise<T>,
): Promise<T | undefined> => {
  try {
    return await write();
  } catch (error) {
    if (!isPassable(error)) throw error;
    ctx.logger?.warn?.(message, { error });
    return undefined;
  }
};
