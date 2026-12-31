import type { FilePath } from '../../../domain/objects/object-id.js';
import type { Context } from '../../../ports/context.js';
import { readableCheckout } from './submodule-absorb.js';
import type { RepositoryCheckout } from './submodule-state.js';

/** A gitlink a move takes along, and the repository it is connected to. */
export interface GitlinkMove {
  readonly from: FilePath;
  readonly to: FilePath;
  readonly repository: RepositoryCheckout | undefined;
}

/** The repository a populated gitlink is connected to; none for an empty directory or a `.git` directory. */
export const connectedRepository = async (
  ctx: Context,
  path: FilePath,
): Promise<RepositoryCheckout | undefined> => {
  const checkout = await readableCheckout(ctx, path);
  return checkout?.via === 'gitfile' ? checkout : undefined;
};
