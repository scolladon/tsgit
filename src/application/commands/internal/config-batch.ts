/** Many settings, one write of `.git/config`. */
import type { Context } from '../../../ports/context.js';
import {
  applyConfigOpInText,
  type ConfigOperation,
  updateConfigOperations,
} from '../../primitives/update-config.js';

export interface ConfigBatch {
  /** Takes one setting, refused here and now when no config can hold it. */
  readonly add: (op: ConfigOperation) => void;
  /** Writes what was taken since the last write; the file is left alone when that is nothing. */
  readonly flush: () => Promise<void>;
}

const openBatch = (ctx: Context): ConfigBatch => {
  const pending: ConfigOperation[] = [];
  return {
    add: (op) => {
      applyConfigOpInText('', op);
      pending.push(op);
    },
    flush: async () => {
      const taken = pending.splice(0);
      if (taken.length > 0) await updateConfigOperations(ctx, taken);
    },
  };
};

/** What was taken before a refusal is written all the same; a write that fails then does not hide the refusal. */
const flushAfterRefusal = async (ctx: Context, batch: ConfigBatch): Promise<void> => {
  try {
    await batch.flush();
  } catch (error) {
    ctx.logger?.warn?.('config settings left unwritten after a refusal', { error });
  }
};

/**
 * Runs `work` and writes the settings it gives in one go: the file ends as if each had been
 * written in turn, also when `work` refuses midway. Until then a config read does not see them.
 */
export const inConfigBatch = async <T>(
  ctx: Context,
  work: (batch: ConfigBatch) => Promise<T>,
): Promise<T> => {
  const batch = openBatch(ctx);
  try {
    const done = await work(batch);
    await batch.flush();
    return done;
  } catch (refusal) {
    await flushAfterRefusal(ctx, batch);
    throw refusal;
  }
};
