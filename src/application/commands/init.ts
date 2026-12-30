import { alreadyInitialized } from '../../domain/index.js';
import type { FilePath, RefName } from '../../domain/objects/object-id.js';
import type { Context } from '../../ports/context.js';
import { lstatIfReachable } from '../primitives/internal/fs-probes.js';
import { bootstrapRepository } from './internal/bootstrap.js';

export interface InitOptions {
  readonly initialBranch?: string;
  readonly bare?: boolean;
  /** git has no equivalent default: absent means sha1, mirroring `git init` with no `--object-format`. */
  readonly objectFormat?: 'sha1' | 'sha256';
}

export interface InitResult {
  readonly path: FilePath;
  readonly initialBranch: RefName;
  readonly bare: boolean;
}

/**
 * Initialize a fresh repository at `ctx.layout.gitDir`. Throws
 * `ALREADY_INITIALIZED` when the target gitDir has a `HEAD`; otherwise
 * delegates to `bootstrapRepository` for the standard layout, which keeps
 * what a gitDir without one already holds.
 *
 * For non-bare repos, the gitDir is `<workDir>/.git`. For bare, gitDir IS the
 * working dir — callers must construct a Context with `bare: true` for that
 * shape.
 */
export const init = async (ctx: Context, opts: InitOptions = {}): Promise<InitResult> => {
  const initialBranch = opts.initialBranch ?? 'main';
  const bare = opts.bare ?? false;
  // Verdict: discovery-tier — a presence probe (already-initialised guard),
  // not a content read; unaffected by what HEAD's content becomes on any backend.
  // A HEAD that links to a branch not born yet is there too.
  if ((await lstatIfReachable(ctx.fs, `${ctx.layout.gitDir}/HEAD`)) !== undefined) {
    throw alreadyInitialized(ctx.layout.gitDir as FilePath);
  }
  const result = await bootstrapRepository(ctx, {
    initialBranch,
    bare,
    ...(opts.objectFormat !== undefined ? { objectFormat: opts.objectFormat } : {}),
  });
  return { path: result.gitDir, initialBranch: result.initialBranch, bare: result.bare };
};
