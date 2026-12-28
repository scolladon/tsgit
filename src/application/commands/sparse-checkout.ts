/**
 * `sparseCheckout` porcelain — git-parity sparse-checkout management, exposed
 * as the `repo.sparseCheckout.*` nested namespace (`list` / `set` / `add` /
 * `reapply` / `disable`). Each verb is a Context-aware function; the namespace
 * binder lives in `internal/sparse-checkout-namespace.ts`.
 *
 * Order of the steps, as git's: `set` and `add` read the index first, so an
 * unreadable one leaves no trace; `set` then records its mode; the arguments
 * are checked next, before the index lock; then `applySparseCheckout` runs and
 * the pattern file is written. So a refused `set` leaves its mode recorded, a
 * refused `add` leaves nothing, and a failed apply leaves the pattern file
 * untouched. `disable` applies, then writes its config.
 */
import { invalidOption, sparsePatternsUnusable } from '../../domain/commands/error.js';
import type { GitIndex, IndexEntry } from '../../domain/git-index/index.js';
import { pathBytesOf } from '../../domain/git-index/index-path-key.js';
import { stripTrailingSpaces } from '../../domain/ignore/parse-gitignore.js';
import { compareBytes, encodeEscaped } from '../../domain/objects/encoding.js';
import type { FilePath } from '../../domain/objects/object-id.js';
import { compareRefNames } from '../../domain/refs/ref-name-order.js';
import {
  assertConeArguments,
  coneDirectoryMatcher,
  normalizeConeDirs,
} from '../../domain/sparse/cone.js';
import {
  buildConeSpec,
  buildSparseMatcher,
  parseCone,
  parseSparseCheckout,
  type SparseMatcher,
  type SparseMatchOptions,
  type SparseSpec,
  serializeCone,
} from '../../domain/sparse/index.js';
import type { Context } from '../../ports/context.js';
import { enableWorktreeConfig } from '../primitives/internal/enable-worktree-config.js';
import { assertRepoSettingsValid } from '../primitives/internal/repo-settings-gate.js';
import { readRawIndex } from '../primitives/read-index.js';
import {
  readSparseMatchOptions,
  readSparsePatternText,
  warnIfDegraded,
} from '../primitives/read-sparse-checkout.js';
import { readSparseConfig, type SparseConfig } from '../primitives/read-sparse-config.js';
import { updateScopedConfigEntries } from '../primitives/update-config.js';
import { writeSparsePatternText } from '../primitives/write-sparse-checkout.js';
import {
  type ApplySparseCheckoutOpts,
  type ApplySparseCheckoutResult,
  applySparseCheckout,
} from './internal/apply-sparse-checkout.js';
import { assertOperationalRepository, requireWorkTree } from './internal/repo-state.js';

export interface SparseCheckoutListResult {
  readonly cone: boolean;
  readonly patterns: ReadonlyArray<string>;
}

export interface SparseCheckoutAppliedResult {
  readonly cone: boolean;
  readonly materialized: number;
  readonly removed: number;
  readonly retained: ReadonlyArray<FilePath>;
  /** The unmerged paths left despite the patterns; absent when none. */
  readonly unmerged?: ReadonlyArray<FilePath>;
  /** Directories outside the cone a cone verb kept because they hold untracked content, in git's raw-byte order of `<dir>/` (`a-b` before `a`); present only when non-empty. */
  readonly untrackedDirectories?: ReadonlyArray<FilePath>;
}

export interface SparseCheckoutSetInput {
  /** Directories in cone mode, patterns otherwise. An empty list keeps the files at the root and nothing else, as git does. */
  readonly patterns: ReadonlyArray<string>;
  readonly cone?: boolean;
  readonly force?: boolean;
  /**
   * Skip the checks on the arguments and nothing else, as git's
   * `--skip-checks`: a leading `/` or `!`, a glob character and a tracked path
   * are then taken as a directory name. No effect in non-cone mode.
   */
  readonly skipChecks?: boolean;
}

export interface SparseCheckoutAddInput {
  /** Directories in cone mode, patterns otherwise. An empty list adds nothing: the pattern file is rewritten from what it holds. */
  readonly patterns: ReadonlyArray<string>;
  readonly force?: boolean;
  /**
   * Skip the checks on the arguments and nothing else, as git's
   * `--skip-checks`: a leading `/` or `!`, a glob character and a tracked path
   * are then taken as a directory name. No effect in non-cone mode.
   */
  readonly skipChecks?: boolean;
}

export interface SparseCheckoutReapplyInput {
  readonly force?: boolean;
}

export interface SparseCheckoutDisableInput {
  readonly force?: boolean;
}

/**
 * Sparse checkout needs a worktree and a quiet repo — gate every verb. The
 * repo-settings class is checked right after the gate, BEFORE the work-tree
 * requirement — git's `sparse-checkout.c` prologue dies on the class before
 * `setup_work_tree`, so a bare repo's `sparse-checkout list` names the class,
 * not the missing work tree.
 */
const assertSparseReady = async (ctx: Context): Promise<void> => {
  await assertOperationalRepository(ctx);
  await assertRepoSettingsValid(ctx);
  requireWorkTree(ctx, 'sparse-checkout');
};

const COMMENT_MARK = '#';

/**
 * The non-cone pattern lines as git's `add_patterns_from_buffer` keeps them:
 * only an empty line or a `#` comment is skipped, a trailing `\r` is dropped
 * and unescaped trailing spaces are trimmed — so a whitespace-only line stays
 * as an empty pattern.
 */
const nonConePatternLines = (text: string): ReadonlyArray<string> =>
  text
    .split('\n')
    .filter((line) => line !== '' && !line.startsWith(COMMENT_MARK))
    .map((line) => stripTrailingSpaces(line.replace(/\r$/, '')));

/** Map a parsed spec onto the `list` output: recursive dirs in git's byte order, or the file's pattern lines. */
const specToList = (spec: SparseSpec, text: string): SparseCheckoutListResult => {
  if (spec.mode === 'cone') {
    return { cone: true, patterns: [...spec.recursive].sort(compareRefNames) };
  }
  return { cone: false, patterns: nonConePatternLines(text) };
};

export const sparseCheckoutList = async (ctx: Context): Promise<SparseCheckoutListResult> => {
  await assertSparseReady(ctx);
  const sparse = await readSparseConfig(ctx);
  if (!sparse.enabled) {
    throw invalidOption('action', 'list requires sparse checkout to be enabled');
  }
  const text = (await readSparsePatternText(ctx)) ?? '';
  const matchOptions = await readSparseMatchOptions(ctx);
  return specToList(parseSparseCheckout(text, sparse.cone, matchOptions).spec, text);
};

/**
 * Build `applySparseCheckout` opts, omitting `force` when undefined —
 * `exactOptionalPropertyTypes` forbids passing an explicit `undefined`.
 */
const applyOpts = (
  matcher: SparseMatcher | undefined,
  force: boolean | undefined,
): ApplySparseCheckoutOpts => (force === undefined ? { matcher } : { matcher, force });

/** A cone verb hands the engine the cone's directory test, so it can clean what the cone leaves. */
const coneOpts = (
  spec: SparseSpec,
  options: SparseMatchOptions,
): Pick<ApplySparseCheckoutOpts, 'inConeDirectory'> =>
  spec.mode === 'cone' ? { inConeDirectory: coneDirectoryMatcher(spec, options) } : {};

/** What a verb applies, and the pattern file text that says it. */
interface SparsePatterns {
  readonly spec: SparseSpec;
  readonly text: string;
}

interface PersistOptions {
  readonly force: boolean | undefined;
  /** The sparse config read before the mode was recorded: the apply reads the index under it, as git does. */
  readonly startConfig: SparseConfig;
  readonly matchOptions: SparseMatchOptions;
}

const DISABLE_ENTRIES = [
  { section: 'core', key: 'sparseCheckout', value: 'false' },
  { section: 'core', key: 'sparseCheckoutCone', value: 'false' },
  { section: 'index', key: 'sparse', value: 'false' },
] as const;

/** Record the mode keys in the worktree layer with the casing git writes them in. */
const recordSparseMode = async (ctx: Context, cone: boolean): Promise<void> => {
  await enableWorktreeConfig(ctx);
  await updateScopedConfigEntries(ctx, 'worktree', [
    { section: 'core', key: 'sparseCheckout', value: 'true' },
    { section: 'core', key: 'sparseCheckoutCone', value: cone ? 'true' : 'false' },
  ]);
};

/**
 * Whether the index holds a path at stage 0, by binary search of its byte
 * order. A path has either one entry at stage 0 or entries at the others, so
 * any entry found decides.
 */
const isTrackedIn =
  ({ entries }: GitIndex) =>
  (path: string): boolean => {
    const wanted = encodeEscaped(path);
    let low = 0;
    let high = entries.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      const entry = entries[middle] as IndexEntry;
      const order = compareBytes(pathBytesOf(entry), wanted);
      if (order === 0) return entry.flags.stage === 0;
      if (order < 0) low = middle + 1;
      else high = middle;
    }
    return false;
  };

/** The directories the arguments of a cone verb name, once git's checks passed or were skipped. */
const coneDirsOf = (
  ctx: Context,
  { patterns, skipChecks }: SparseCheckoutAddInput,
  index: GitIndex,
): ReadonlyArray<string> => {
  if (skipChecks !== true) assertConeArguments(patterns, isTrackedIn(index));
  return normalizeConeDirs(patterns, { windowsPathSyntax: ctx.windowsPathSyntax === true });
};

/**
 * Apply the patterns, then persist their text. The apply reads the index under
 * the config read before any mode was recorded.
 */
const applyAndPersist = async (
  ctx: Context,
  { spec, text }: SparsePatterns,
  options: PersistOptions,
): Promise<SparseCheckoutAppliedResult> => {
  const applied = await applySparseCheckout(ctx, {
    ...applyOpts(buildSparseMatcher(spec, options.matchOptions), options.force),
    ...coneOpts(spec, options.matchOptions),
    startConfig: options.startConfig,
  });
  await writeSparsePatternText(ctx, text);
  return toApplied(spec.mode === 'cone', applied);
};

/** What git's `set` writes in non-cone mode when it is given no pattern. */
const ROOT_FILES_ONLY = ['/*', '!/*/'] as const;

export const sparseCheckoutSet = async (
  ctx: Context,
  input: SparseCheckoutSetInput,
): Promise<SparseCheckoutAppliedResult> => {
  await assertSparseReady(ctx);
  const startConfig = await readSparseConfig(ctx);
  const useCone = input.cone ?? (startConfig.enabled ? startConfig.cone : true);
  const index = await readRawIndex(ctx);
  if (input.cone !== undefined || !startConfig.enabled) await recordSparseMode(ctx, useCone);
  const matchOptions = await readSparseMatchOptions(ctx);
  const patterns = useCone
    ? conePatterns(coneDirsOf(ctx, input, index), matchOptions)
    : nonConePatterns(input.patterns.length === 0 ? ROOT_FILES_ONLY : input.patterns);
  return applyAndPersist(ctx, patterns, { force: input.force, startConfig, matchOptions });
};

export const sparseCheckoutAdd = async (
  ctx: Context,
  input: SparseCheckoutAddInput,
): Promise<SparseCheckoutAppliedResult> => {
  await assertSparseReady(ctx);
  const startConfig = await readSparseConfig(ctx);
  if (!startConfig.enabled) {
    throw invalidOption('action', 'add requires sparse checkout to be enabled');
  }
  const index = await readRawIndex(ctx);
  const matchOptions = await readSparseMatchOptions(ctx);
  const patterns = startConfig.cone
    ? await extendedCone(ctx, coneDirsOf(ctx, input, index), matchOptions)
    : await extendedPatterns(ctx, input.patterns);
  return applyAndPersist(ctx, patterns, { force: input.force, startConfig, matchOptions });
};

export const sparseCheckoutReapply = async (
  ctx: Context,
  input?: SparseCheckoutReapplyInput,
): Promise<SparseCheckoutAppliedResult> => {
  await assertSparseReady(ctx);
  const sparse = await readSparseConfig(ctx);
  if (!sparse.enabled) {
    throw invalidOption('action', 'reapply requires sparse checkout to be enabled');
  }
  const text = await readSparsePatternText(ctx);
  const matchOptions = await readSparseMatchOptions(ctx);
  const parsed = parseSparseCheckout(text ?? '', sparse.cone, matchOptions);
  if (text !== undefined) warnIfDegraded(ctx, parsed);
  const applied = await applySparseCheckout(ctx, {
    ...applyOpts(buildSparseMatcher(parsed.spec, matchOptions), input?.force),
    ...(text === undefined ? {} : coneOpts(parsed.spec, matchOptions)),
  });
  return toApplied(sparse.cone, applied);
};

export const sparseCheckoutDisable = async (
  ctx: Context,
  input?: SparseCheckoutDisableInput,
): Promise<SparseCheckoutAppliedResult> => {
  await assertSparseReady(ctx);
  const applied = await applySparseCheckout(ctx, applyOpts(undefined, input?.force));
  await enableWorktreeConfig(ctx);
  await updateScopedConfigEntries(ctx, 'worktree', DISABLE_ENTRIES);
  return toApplied(false, applied);
};

/** Non-cone file text: one pattern per line, each terminated as git writes it. */
const nonConeText = (patterns: ReadonlyArray<string>): string =>
  patterns.map((pattern) => `${pattern}\n`).join('');

const conePatterns = (
  dirs: ReadonlyArray<string>,
  matchOptions: SparseMatchOptions,
): SparsePatterns => {
  const spec = buildConeSpec(dirs, matchOptions);
  return { spec, text: serializeCone(spec) };
};

/**
 * Patterns the caller chose to match as such: they keep gitignore's
 * last-match-wins semantics even when they happen to be cone-shaped, for a
 * cone parse would select a different path set.
 */
const nonConePatterns = (patterns: ReadonlyArray<string>): SparsePatterns => {
  const text = nonConeText(patterns);
  return { spec: parseSparseCheckout(text, false).spec, text };
};

/** The pattern file `add` extends; git refuses to start one. */
const requirePatternText = async (ctx: Context): Promise<string> => {
  const text = await readSparsePatternText(ctx);
  if (text === undefined) throw sparsePatternsUnusable('absent');
  return text;
};

const extendedCone = async (
  ctx: Context,
  added: ReadonlyArray<string>,
  matchOptions: SparseMatchOptions,
): Promise<SparsePatterns> => {
  const current = parseCone(await requirePatternText(ctx), matchOptions);
  if (current === undefined) throw sparsePatternsUnusable('not-cone');
  // git takes the added directories first, so a parent they share with a kept
  // one in another case is written in their spelling.
  return conePatterns([...added, ...current.recursive], matchOptions);
};

const extendedPatterns = async (
  ctx: Context,
  added: ReadonlyArray<string>,
): Promise<SparsePatterns> =>
  nonConePatterns([...nonConePatternLines(await requirePatternText(ctx)), ...added]);

const toApplied = (
  cone: boolean,
  applied: ApplySparseCheckoutResult,
): SparseCheckoutAppliedResult => ({
  cone,
  materialized: applied.materialized,
  removed: applied.removed,
  retained: applied.retained,
  ...(applied.unmerged === undefined ? {} : { unmerged: applied.unmerged }),
  ...(applied.untrackedDirectories === undefined
    ? {}
    : { untrackedDirectories: applied.untrackedDirectories }),
});
