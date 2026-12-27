import type { IndexEntry } from '../../../domain/git-index/index-entry.js';
import type { IgnoreLevel, IgnoreRuleset } from '../../../domain/ignore/index.js';
import {
  chainExclusion,
  matchBeneathChain,
  parentDirectoryOf,
  type VerboseMatch,
} from '../../../domain/ignore/matcher-stack.js';
import type { FilePath, ObjectId } from '../../../domain/objects/object-id.js';
import type { Context } from '../../../ports/context.js';
import { readConfig } from '../config-read.js';
import type { IgnorePredicate } from './ignore-predicate.js';
import { lazily } from './lazily.js';
import {
  gitignorePathOf,
  readGitignore,
  readGitignoreBlob,
  readGlobalExcludes,
  readInfoExclude,
  readSkippedGitignoreIds,
  skippedGitignoreIds,
} from './read-gitignore.js';

export interface IgnoreEvaluator {
  /** Base levels available before the walk begins (global → info → repo-root, in order). */
  readonly base: ReadonlyArray<IgnoreLevel>;
  /**
   * Read the ruleset of a directory's `.gitignore`; an absent file yields
   * nothing. Nothing is kept: the session asks once per directory.
   * `dir === ''` is the repo root; non-root values are POSIX-relative
   * `FilePath`s (no trailing slash).
   */
  readonly loadDirRules: (dir: FilePath | '') => Promise<IgnoreRuleset | undefined>;
}

/** What git reads at setup, before it looks at any path: the global excludes, then `info/exclude`. */
export interface StandardExcludes {
  readonly caseFold: boolean;
  readonly levels: ReadonlyArray<IgnoreLevel>;
}

export const readStandardExcludes = async (ctx: Context): Promise<StandardExcludes> => {
  const caseFold = (await readConfig(ctx)).core?.ignoreCase === true;
  const levels: IgnoreLevel[] = [];
  const global = await readGlobalExcludes(ctx, { caseFold });
  if (global !== undefined) levels.push({ basedir: '', rules: global, kind: 'global' });
  const info = await readInfoExclude(ctx, { caseFold });
  if (info !== undefined) levels.push({ basedir: '', rules: info, kind: 'info' });
  return { caseFold, levels };
};

/** An index a caller already holds, so the ignore reader need not read it again. */
export interface HeldIndex {
  readonly entries: ReadonlyArray<IndexEntry>;
}

type SkippedIds = () => Promise<ReadonlyMap<string, ObjectId>>;

/** git reads a .gitignore the work tree lacks from the index, but only a stage-0 entry flagged skip-worktree gives rules. */
const readFromIndex = async (
  ctx: Context,
  skipped: SkippedIds,
  dir: FilePath | '',
  caseFold: boolean,
): Promise<IgnoreRuleset | undefined> => {
  const id = (await skipped()).get(gitignorePathOf(dir));
  return id === undefined ? undefined : readGitignoreBlob(ctx, id, { caseFold });
};

/**
 * Build an `IgnoreEvaluator` from the four repository-wide ignore sources.
 * Per-directory `.gitignore` files are NOT loaded eagerly —
 * the ignore session loads them on demand, one leading directory at a
 * time, so nothing at or beneath an excluded directory is ever read.
 * A caller that already read the standard excludes hands them in; one that
 * already holds the index hands that in too.
 */
export const buildIgnoreEvaluator = async (
  ctx: Context,
  standard?: StandardExcludes,
  index?: HeldIndex,
): Promise<IgnoreEvaluator> => {
  const { caseFold, levels } = standard ?? (await readStandardExcludes(ctx));
  const skipped = lazily(() =>
    index === undefined
      ? readSkippedGitignoreIds(ctx)
      : Promise.resolve(skippedGitignoreIds(index.entries)),
  );
  const loadDirRules = async (dir: FilePath | ''): Promise<IgnoreRuleset | undefined> =>
    (await readGitignore(ctx, dir, { caseFold })) ?? readFromIndex(ctx, skipped, dir, caseFold);
  const base = [...levels];
  const root = await loadDirRules('');
  if (root !== undefined) base.push({ basedir: '', rules: root, kind: 'gitignore' });
  return { base, loadDirRules };
};

/** One ignore judgement for a command: rules read lazily, one outcome per directory chain. */
export interface IgnoreSession {
  /** git's verdict for one path, with the rule that decided it. */
  readonly match: (path: FilePath, isDirectory: boolean) => Promise<VerboseMatch>;
}

type ChainOutcome = Promise<VerboseMatch | undefined>;

interface SessionState {
  readonly evaluator: IgnoreEvaluator;
  readonly stack: IgnoreLevel[];
  /** The first excluded directory on each directory's chain, root-first; the root has none. */
  readonly chains: Map<FilePath | '', ChainOutcome>;
}

const pushDirRules = async (state: SessionState, directory: FilePath): Promise<void> => {
  const rules = await state.evaluator.loadDirRules(directory);
  if (rules !== undefined) state.stack.push({ basedir: directory, rules, kind: 'gitignore' });
};

const resolveChain = async (
  state: SessionState,
  directory: FilePath,
  above: ChainOutcome,
): ChainOutcome => {
  const exclusion = chainExclusion(state.stack, directory, await above);
  if (exclusion === undefined) await pushDirRules(state, directory);
  return exclusion;
};

const rememberChain = (
  state: SessionState,
  directory: FilePath,
  above: ChainOutcome,
): ChainOutcome => {
  const chain = resolveChain(state, directory, above);
  state.chains.set(directory, chain);
  return chain;
};

// Walks up to the nearest directory whose chain is known, then settles the missing ones
// root-first. A loop, not a recursion: a path may hold more directories than the call stack
// holds frames. The root's chain is always known, so the walk ends before it.
const settleChain = (state: SessionState, directory: FilePath): ChainOutcome => {
  const missing: FilePath[] = [];
  let at: FilePath | '' = directory;
  let known = state.chains.get(at);
  while (known === undefined) {
    missing.push(at as FilePath);
    at = parentDirectoryOf(at as FilePath);
    known = state.chains.get(at);
  }
  return missing.reduceRight((above, next) => rememberChain(state, next, above), known);
};

const chainOf = (state: SessionState, directory: FilePath | ''): ChainOutcome =>
  state.chains.get(directory) ?? settleChain(state, directory as FilePath);

export const createIgnoreSession = async (
  ctx: Context,
  standard?: StandardExcludes,
  index?: HeldIndex,
): Promise<IgnoreSession> => {
  const evaluator = await buildIgnoreEvaluator(ctx, standard, index);
  const state: SessionState = {
    evaluator,
    stack: [...evaluator.base],
    chains: new Map([['', Promise.resolve(undefined)]]),
  };
  return {
    match: async (path, isDirectory) =>
      matchBeneathChain(
        state.stack,
        path,
        isDirectory,
        await chainOf(state, parentDirectoryOf(path)),
      ),
  };
};

/**
 * Build the ignore predicate shared by the walk and the pre-flight checks. One session backs
 * every call: a path beneath an excluded directory is ignored, and nothing at or beneath that
 * directory is read.
 */
export const buildRepoIgnorePredicate = async (
  ctx: Context,
  index?: HeldIndex,
): Promise<IgnorePredicate> => {
  const session = await createIgnoreSession(ctx, undefined, index);
  return async (path, isDirectory, exactPath = path) =>
    (await session.match(exactPath, isDirectory)).verdict === 'ignored';
};
