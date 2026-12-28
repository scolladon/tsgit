/**
 * `sparseCheckout` porcelain — git-parity sparse-checkout management, exposed
 * as the `repo.sparseCheckout.*` nested namespace (`list` / `set` / `add` /
 * `reapply` / `disable`). Each verb is a Context-aware function; the namespace
 * binder lives in `internal/sparse-checkout-namespace.ts`.
 *
 * Persistence ordering, as git's: `set` records its mode config first, then
 * runs `applySparseCheckout`, then writes the pattern file; `disable` applies,
 * then writes its config. A failed apply leaves the pattern file untouched.
 */
import { invalidOption } from '../../domain/commands/error.js';
import { stripTrailingSpaces } from '../../domain/ignore/parse-gitignore.js';
import type { FilePath } from '../../domain/objects/object-id.js';
import { compareRefNames } from '../../domain/refs/ref-name-order.js';
import { coneDirectoryMatcher, normalizeConeDirs } from '../../domain/sparse/cone.js';
import {
  buildConeSpec,
  buildSparseMatcher,
  parseSparseCheckout,
  type SparseMatcher,
  type SparseMatchOptions,
  type SparseSpec,
  serializeCone,
} from '../../domain/sparse/index.js';
import type { Context } from '../../ports/context.js';
import { enableWorktreeConfig } from '../primitives/internal/enable-worktree-config.js';
import { assertRepoSettingsValid } from '../primitives/internal/repo-settings-gate.js';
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
  readonly patterns: ReadonlyArray<string>;
  readonly cone?: boolean;
  readonly force?: boolean;
}

export interface SparseCheckoutAddInput {
  readonly patterns: ReadonlyArray<string>;
  readonly force?: boolean;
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

interface PersistOptions {
  readonly force: boolean | undefined;
  readonly recordMode: boolean;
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
 * When asked, record the mode first — git's `set` writes its config before it
 * touches the work tree, so a refused update leaves the config written — then
 * apply `spec` and persist the pattern file. The apply reads the index under
 * the config read before the mode was recorded.
 */
const applyAndPersist = async (
  ctx: Context,
  spec: SparseSpec,
  text: string,
  options: PersistOptions,
): Promise<SparseCheckoutAppliedResult> => {
  if (options.recordMode) {
    await recordSparseMode(ctx, spec.mode === 'cone');
  }
  const applied = await applySparseCheckout(ctx, {
    ...applyOpts(buildSparseMatcher(spec, options.matchOptions), options.force),
    ...coneOpts(spec, options.matchOptions),
    startConfig: options.startConfig,
  });
  await writeSparsePatternText(ctx, text);
  return toApplied(spec.mode === 'cone', applied);
};

export const sparseCheckoutSet = async (
  ctx: Context,
  input: SparseCheckoutSetInput,
): Promise<SparseCheckoutAppliedResult> => {
  await assertSparseReady(ctx);
  if (input.patterns.length === 0) {
    throw invalidOption('patterns', 'set requires at least one pattern');
  }
  const sparse = await readSparseConfig(ctx);
  const useCone = input.cone ?? (sparse.enabled ? sparse.cone : true);
  const matchOptions = await readSparseMatchOptions(ctx);
  const { spec, text } = buildSpecAndText(useCone, input.patterns, matchOptions);
  const recordMode = input.cone !== undefined || !sparse.enabled;
  return applyAndPersist(ctx, spec, text, {
    force: input.force,
    recordMode,
    startConfig: sparse,
    matchOptions,
  });
};

export const sparseCheckoutAdd = async (
  ctx: Context,
  input: SparseCheckoutAddInput,
): Promise<SparseCheckoutAppliedResult> => {
  await assertSparseReady(ctx);
  if (input.patterns.length === 0) {
    throw invalidOption('patterns', 'add requires at least one pattern');
  }
  const sparse = await readSparseConfig(ctx);
  if (!sparse.enabled) {
    throw invalidOption('action', 'add requires sparse checkout to be enabled');
  }
  const existing = (await readSparsePatternText(ctx)) ?? '';
  const matchOptions = await readSparseMatchOptions(ctx);
  const { spec, text } = combineSpecAndText(sparse.cone, existing, input.patterns, matchOptions);
  return applyAndPersist(ctx, spec, text, {
    force: input.force,
    recordMode: false,
    startConfig: sparse,
    matchOptions,
  });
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

/** Build the spec + on-disk text for a fresh `set` from the user's patterns. */
const buildSpecAndText = (
  useCone: boolean,
  patterns: ReadonlyArray<string>,
  matchOptions: SparseMatchOptions,
): { readonly spec: SparseSpec; readonly text: string } => {
  if (useCone) {
    const spec = buildConeSpec(normalizeConeDirs(patterns), matchOptions);
    return { spec, text: serializeCone(spec) };
  }
  const text = nonConeText(patterns);
  // `false`: the caller chose non-cone, so the patterns are interpreted with
  // gitignore last-match-wins semantics even when they happen to be
  // cone-shaped — a cone parse would select a different path set.
  return { spec: parseSparseCheckout(text, false).spec, text };
};

/** Build the combined spec + text for `add` — existing patterns plus the new ones. */
const combineSpecAndText = (
  useCone: boolean,
  existing: string,
  added: ReadonlyArray<string>,
  matchOptions: SparseMatchOptions,
): { readonly spec: SparseSpec; readonly text: string } => {
  if (useCone) {
    const current = parseSparseCheckout(existing, true, matchOptions).spec;
    const kept = current.mode === 'cone' ? [...current.recursive] : [];
    // git takes the added directories first, so a parent they share with a kept
    // one in another case is written in their spelling.
    const spec = buildConeSpec([...normalizeConeDirs(added), ...kept], matchOptions);
    return { spec, text: serializeCone(spec) };
  }
  const kept = specToList(parseSparseCheckout(existing, false).spec, existing).patterns;
  const text = nonConeText([...kept, ...added]);
  // `false`: non-cone mode — interpret the combined patterns with gitignore
  // semantics even if the result is cone-shaped (see `buildSpecAndText`).
  return { spec: parseSparseCheckout(text, false).spec, text };
};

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
