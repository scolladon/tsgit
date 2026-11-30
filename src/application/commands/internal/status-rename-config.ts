import type { Context } from '../../../ports/context.js';
import { walkStatusRenameSlots } from '../../primitives/config-read.js';
import { throwEagerCandidate } from '../../primitives/internal/repo-state.js';
import { DEFAULT_PAIRING, type StagedPairing } from './status-rename-pairing.js';

/** A zero limit lifts the cap; a negative one falls back to the default, as git's status does. */
const effectiveLimit = (limit: number | undefined): number | undefined =>
  limit === undefined || limit < 0 ? undefined : limit;

/** git's `git_status_config` rename slots, settled by its config walk; the walk's first refusal throws. */
export const readStatusRenameConfig = async (ctx: Context): Promise<StagedPairing> => {
  const walk = await walkStatusRenameSlots(ctx);
  if (walk.refusal !== undefined) {
    return throwEagerCandidate({ ...walk.refusal, line: walk.refusal.entry.line });
  }
  return {
    mode: walk.slots.renames ?? DEFAULT_PAIRING.mode,
    limit: effectiveLimit(walk.slots.limit),
  };
};
