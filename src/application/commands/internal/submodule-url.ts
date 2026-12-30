import { invalidOption } from '../../../domain/commands/error.js';
import { HEADS_PREFIX } from '../../../domain/refs/ref-prefixes.js';
import { shortBranchName } from '../../../domain/refs/short-branch-name.js';
import { DEFAULT_REMOTE } from '../../../domain/remote.js';
import {
  isRelativeSubmoduleUrl,
  resolveSubmoduleUrl,
} from '../../../domain/submodule/relative-url.js';
import type { Context } from '../../../ports/context.js';
import { type ParsedConfig, readConfig } from '../../primitives/config-read.js';
import { buildRemoteTable } from './remote-config.js';
import { currentBranchRef } from './repo-state.js';
import type { PathedRow } from './submodule-selection.js';

/** The short name of the branch HEAD is on; `undefined` when detached. */
export const currentBranchName = async (ctx: Context): Promise<string | undefined> => {
  const ref = await currentBranchRef(ctx);
  return ref?.startsWith(HEADS_PREFIX) ? shortBranchName(ref) : undefined;
};

/**
 * The base URL relative `.gitmodules` URLs resolve against: the current
 * branch's upstream remote (`branch.<HEAD>.remote`, default `origin`) URL,
 * falling back to the superproject's worktree path when no remote URL is set
 * (git's "own authoritative upstream").
 */
const resolveBaseUrl = async (
  ctx: Context,
  workDir: string,
  config: ParsedConfig,
): Promise<string> => {
  const branch = await currentBranchName(ctx);
  const remoteName =
    (branch !== undefined ? config.branch?.get(branch)?.remote : undefined) ?? DEFAULT_REMOTE;
  return config.remote?.get(remoteName)?.url ?? workDir;
};

/**
 * Resolves a `.gitmodules` url to the url a submodule is registered under, or, given the way up
 * from the submodule to the superproject, to the url its own remote gets.
 */
export type SubmoduleUrlResolver = (url: string, upPath?: string) => Promise<string>;

/**
 * git's `resolve_relative_url`: only a relative url reads the superproject's
 * remote table — logging its `/`-named remote warnings — and one command reads
 * it once, however many rows resolve against it.
 */
export const createSubmoduleUrlResolver = (ctx: Context, workDir: string): SubmoduleUrlResolver => {
  let base: Promise<string> | undefined;
  const readBase = async (): Promise<string> => {
    await buildRemoteTable(ctx);
    return resolveBaseUrl(ctx, workDir, await readConfig(ctx));
  };
  return async (url, upPath) => {
    if (!isRelativeSubmoduleUrl(url)) return url;
    base ??= readBase();
    return resolveSubmoduleUrl(await base, url, upPath);
  };
};

export const resolveRowUrl = (
  run: { readonly resolveUrl: SubmoduleUrlResolver },
  { name, url }: PathedRow,
): Promise<string> => {
  if (url === undefined) throw invalidOption(`submodule.${name}.url`, 'no url in .gitmodules');
  return run.resolveUrl(url);
};
