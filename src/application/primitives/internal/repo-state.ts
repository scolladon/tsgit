import {
  configBadBooleanValue,
  configBadNumericValue,
  configBadZlibLevel,
  configInvalidEnumValue,
  configMissingValue,
  configUnknownValue,
  operationInProgress,
} from '../../../domain/commands/error.js';
import { notARepository, workTreeConfigInvalid, workTreeRequired } from '../../../domain/index.js';
import { RefName } from '../../../domain/objects/index.js';
import type { FilePath } from '../../../domain/objects/object-id.js';
import { refNotFound } from '../../../domain/refs/error.js';
import { isPseudoRef } from '../../../domain/refs/per-worktree-ref.js';
import { CHERRY_PICK_HEAD, MERGE_HEAD, REVERT_HEAD } from '../../../domain/refs/state-files.js';
import {
  dubiousOwnership,
  implicitBareRepository,
  repositoryExtensionsUnsupported,
  repositoryFormatVersionUnsupported,
} from '../../../domain/repository/error.js';
import { isRefsLinkText, isValidHeadContent } from '../../../domain/repository/head-ref.js';
import {
  AM,
  CHERRY_PICK,
  MERGE,
  type PendingOperation,
  REBASE,
  REVERT,
} from '../../../domain/sequencer/operation-labels.js';
import type { Context, RepositoryFormatRefusal } from '../../../ports/context.js';
import {
  type DiffKeyRefusal,
  findFirstInvalidAbbrev,
  findFirstInvalidAutoCrlf,
  findFirstInvalidAutoSetupMerge,
  findFirstInvalidAutoSetupRebase,
  findFirstInvalidBoolean,
  findFirstInvalidBooleanAt,
  findFirstInvalidCheckStat,
  findFirstInvalidCheckStatAt,
  findFirstInvalidCompression,
  findFirstInvalidDisambiguate,
  findFirstInvalidLogAllRefUpdates,
  findFirstInvalidSafeCrlf,
  findFirstValuelessEntry,
  findFirstValuelessEntryAt,
  type InvalidBooleanEntry,
  type InvalidCompressionEntry,
  type InvalidIntEntry,
  memoizeGateVerdict,
  openConfigEpoch,
  type ValuelessEntry,
} from '../config-read.js';
import { readActiveWorktreeSections } from '../config-scoped-read.js';
import {
  coreKeyEntries,
  isWorktreeConfigExtensionOn,
  sectionKeyEntries,
} from '../read-sparse-config.js';
import { getRefStore, type ResolveDirectResult } from '../ref-store.js';
import { resolveWorktreeScopePath } from './config-scope.js';
import { type HeadFile, validateHead } from './head-file.js';
import { assertRepoSettingsValid } from './repo-settings-gate.js';
import { rootRefExists } from './root-ref.js';

const HEAD_REF = RefName.from('HEAD');

/**
 * `readHeadRaw`'s return shape: `ResolveDirectResult` narrowed to exclude
 * `'missing'` (`readHeadRaw` throws `REF_NOT_FOUND` for that case instead of
 * returning it) — one shape, not two structurally identical unions. Kept as
 * a named alias so `HeadState` stays the type every call site imports.
 */
export type HeadState = Exclude<ResolveDirectResult, { readonly kind: 'missing' }>;

/**
 * Smallest-`line` selection shared by every config gate that races entries by
 * line: distinct keys always occupy distinct physical config lines (the
 * tokenizer emits at most one entry per line), so ties never occur and `<`
 * alone decides.
 */
export const pickLowerLine = <T extends { readonly line: number }>(
  a: T | undefined,
  b: T | undefined,
): T | undefined => {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return a.line < b.line ? a : b;
};

const DISCOVERY_CORE_BOOLEAN_KEYS: ReadonlyArray<string> = ['bare'];
const DISCOVERY_EXTENSIONS_BOOLEAN_KEYS: ReadonlyArray<string> = ['worktreeconfig'];

/**
 * git's discovery-tier boolean refusal: `core.bare` and
 * `extensions.worktreeConfig` refuse EVERY command, the `config` porcelain
 * included, which is why the gate sits in `assertRepository` rather than the
 * `[core]`-only eager gate the porcelain deliberately skips.
 */
const assertDiscoveryBooleansValid = async (ctx: Context): Promise<void> => {
  const [coreBare, worktreeConfig] = await Promise.all([
    findFirstInvalidBoolean(ctx, 'core', undefined, DISCOVERY_CORE_BOOLEAN_KEYS),
    findFirstInvalidBoolean(ctx, 'extensions', undefined, DISCOVERY_EXTENSIONS_BOOLEAN_KEYS),
  ]);
  const found = pickLowerLine(coreBare, worktreeConfig);
  if (found !== undefined) throw configBadBooleanValue(found.key, found.source, found.value);
};

/**
 * Confirm `ctx` points at a real repository: `${gitDir}/HEAD` exists AND its
 * content parses as a head — git refuses a present-but-malformed gitdir with
 * the same up-front `not a git repository` fatal it uses for an absent one,
 * so an explicit `gitDir` naming a directory whose `HEAD` is garbage must
 * not be half-operated on — then run the discovery-tier boolean gate.
 * Returns the repo root (workDir for non-bare; gitDir for bare repos where
 * gitDir IS the root).
 */
export const assertRepository = async (ctx: Context): Promise<FilePath> => {
  await assertGitDirUsable(ctx);
  return await assertDiscoveryAndRoot(ctx);
};

/**
 * The up-front `not a git repository` refusal: a bootstrap layout over an
 * unsearchable gitdir (marked at open time, so a discovered layout pays no
 * extra I/O) or a gitdir without a usable `HEAD`.
 */
const assertGitDirUsable = async (ctx: Context): Promise<void> => {
  if (ctx.layout.unsearchableGitDir === true || !(await hasUsableHead(ctx))) {
    throw notARepository((ctx.layout.workDir ?? ctx.layout.gitDir) as FilePath);
  }
};

/**
 * `assertDiscoveryBooleansValid` plus the resolved repo root — the part of
 * `assertRepository` that runs once `hasUsableHead` has passed. Extracted so
 * the memoised operational verdict (`computeGateVerdict`, below) can share it
 * without re-running `hasUsableHead`, which stays per-command.
 */
const assertDiscoveryAndRoot = async (ctx: Context): Promise<FilePath> => {
  await assertDiscoveryBooleansValid(ctx);
  return (ctx.layout.workDir ?? ctx.layout.gitDir) as FilePath;
};

/**
 * The SAME head predicate discovery applies (`validate_headref`): a symlinked
 * `HEAD` is judged by its LINK TEXT — `refs/…` qualifies even when dangling —
 * and a regular file by its content. Keeping the two tiers on one rule is
 * what stops a directory from passing discovery and then refusing every
 * command. The read itself is `validateHead`'s job (discovery-tier: this
 * runs BEFORE a ref backend exists, so it stays a raw files-layout probe; a
 * reftable repository satisfies it through the stub file exactly as git
 * intends) — this predicate only interprets the shape it returns, and an
 * `unusable` result (absent, EACCES, EISDIR, EIO, …) always collapses to
 * "no usable head": git's own `validate_headref` returns the same -1 for a
 * failed `open`, so the refusal outcome matches regardless of the failure
 * class.
 */
export const hasUsableHead = async (ctx: Context): Promise<boolean> =>
  isUsableHead(await validateHead(ctx));

export const isUsableHead = (head: HeadFile): boolean => {
  if (head.kind === 'symlink') return isRefsLinkText(head.linkText);
  if (head.kind === 'file') return isValidHeadContent(head.content);
  return false;
};

const CHECK_STAT_KEY = 'checkstat';

const CORE_STRING_KEYS: ReadonlyArray<string> = [
  'excludesfile',
  'attributesfile',
  'disambiguate',
  CHECK_STAT_KEY,
];
// `logallrefupdates` is deliberately excluded: it accepts a third literal
// ("always") beyond git's boolean grammar, so it takes its own tri-state-aware
// finder (`findFirstInvalidLogAllRefUpdates`) rather than this plain set.
const SPARSE_BOOLEAN_KEYS: ReadonlyArray<string> = ['expectfilesoutsideofpatterns'];
const SPARSE_GATED_KEYS: ReadonlySet<string> = new Set(SPARSE_BOOLEAN_KEYS);

const CORE_BOOLEAN_KEYS: ReadonlyArray<string> = [
  'ignorecase',
  'sparsecheckout',
  'sparsecheckoutcone',
  'filemode',
  'trustctime',
  'quotepath',
];

export type EagerCandidate =
  | { readonly kind: 'numeric'; readonly line: number; readonly entry: InvalidIntEntry }
  | { readonly kind: 'unknown'; readonly line: number; readonly entry: InvalidBooleanEntry }
  | { readonly kind: 'valueless'; readonly line: number; readonly entry: ValuelessEntry }
  | { readonly kind: 'compression'; readonly line: number; readonly entry: InvalidCompressionEntry }
  | { readonly kind: 'boolean'; readonly line: number; readonly entry: InvalidBooleanEntry }
  | { readonly kind: 'enum'; readonly line: number; readonly entry: InvalidBooleanEntry };

export const toCandidate = (refusal: DiffKeyRefusal | undefined): EagerCandidate | undefined =>
  refusal === undefined ? undefined : { ...refusal, line: refusal.entry.line };

export const throwEagerCandidate = (candidate: EagerCandidate): never => {
  if (candidate.kind === 'numeric') {
    const { entry } = candidate;
    throw configBadNumericValue(entry.key, entry.source, entry.value, entry.reason);
  }
  if (candidate.kind === 'unknown') {
    const { entry } = candidate;
    throw configUnknownValue(entry.key, entry.value, entry.source, entry.line);
  }
  if (candidate.kind === 'valueless') {
    const { entry } = candidate;
    throw configMissingValue(entry.key, entry.source, entry.line);
  }
  if (candidate.kind === 'boolean') {
    const { entry } = candidate;
    throw configBadBooleanValue(entry.key, entry.source, entry.value);
  }
  if (candidate.kind === 'enum') {
    const { entry } = candidate;
    throw configInvalidEnumValue(entry.key, entry.source, entry.value, entry.line);
  }
  const { entry } = candidate;
  if (entry.failure.kind === 'numeric') {
    throw configBadNumericValue(entry.key, entry.source, entry.failure.value, entry.failure.reason);
  }
  throw configBadZlibLevel(entry.failure.level);
};

/**
 * Refuse when a `[core]` path-like (`excludesfile`/`attributesfile`) is
 * present-but-valueless, when a compression key (`loosecompression`/
 * `compression`) is present with any invalid value (valueless, bad integer,
 * or integer outside zlib's `-1..9`), or when a boolean key (`core.ignoreCase`,
 * `core.sparseCheckout`, `core.sparseCheckoutCone`, `core.logAllRefUpdates`,
 * `core.quotePath`, and `branch.autoSetupMerge`, whose three exact literals
 * precede that grammar) holds a value git's boolean grammar refuses, or when `branch.autoSetupRebase` is valueless or
 * outside its four literals, or when `core.abbrev` is valueless or unusable — mirroring git's eager `git_default_config`
 * validation, which dies on the operational surface while the `config` porcelain
 * (`assertRepository` alone) survives. `hookspath` is NOT in this broad set:
 * it dies on a narrower surface.
 *
 * `core.maxTreeDepth` used to be checked here too, first and unconditionally.
 * It no longer is: measured against git 2.55.0 on `status`/`commit` alone —
 * two of the five commands where git happens to name the class ahead of a
 * streaming class — that ordering generalised into a claim that did not
 * hold, and the eager gate over-refused three verbs git runs (`branch.list`,
 * `tag.list`, `branch.rename`) because git has no die-set for the class at
 * all: it is reached only by the object store, the index, the commit-graph,
 * or one of four builtins' own prologues. The class now lives at those
 * boundaries (`internal/repo-settings-gate.ts`'s `assertRepoSettingsValid`),
 * validated independently of this gate.
 *
 * The `core.packedGit*` bounds joined that class for the same reason: git
 * reads them in `prepare_repo_settings`, so `branch --list` and `tag --list`
 * never see them.
 *
 * Cross-class ordering: run every finder below and throw the LOWEST-line
 * entry's shape — valueless (`CONFIG_MISSING_VALUE`), numeric and compression
 * (`CONFIG_BAD_NUMERIC_VALUE` / `CONFIG_BAD_ZLIB_LEVEL`), boolean
 * (`CONFIG_BAD_BOOLEAN_VALUE`) or enum. No-op when every class is valid or
 * absent.
 */
export const assertEagerConfigValid = async (ctx: Context): Promise<void> => {
  const selected = await selectEagerCandidate(ctx);
  if (selected !== undefined) throwEagerCandidate(selected);
};

/** The lowest-line entry among every eager class, or `undefined` when all are valid or absent. */
const selectEagerCandidate = async (ctx: Context): Promise<EagerCandidate | undefined> => {
  const candidates: ReadonlyArray<EagerCandidate | undefined> = [
    ...(await coreCandidates(ctx)),
    ...(await sparseCandidates(ctx)),
    ...(await autoSetupRebaseCandidates(ctx)),
    toCandidate(await findFirstInvalidAbbrev(ctx)),
  ];
  return candidates.reduce<EagerCandidate | undefined>(
    (winner, candidate) => pickLowerLine(winner, candidate),
    undefined,
  );
};

/** `[sparse]` booleans git refuses at config load, whether or not sparse checkout is on. */
const sparseCandidates = async (
  ctx: Context,
): Promise<ReadonlyArray<EagerCandidate | undefined>> => {
  const invalid = await findFirstInvalidBoolean(ctx, 'sparse', undefined, SPARSE_BOOLEAN_KEYS);
  return [
    invalid === undefined ? undefined : { kind: 'boolean', line: invalid.line, entry: invalid },
  ];
};

/** `[core]` keys: string, compression, boolean, tri-state and enum entries git refuses at config load. */
const coreCandidates = async (ctx: Context): Promise<ReadonlyArray<EagerCandidate | undefined>> => {
  const [
    str,
    comp,
    boolCore,
    logAllRefUpdates,
    autoCrlf,
    safeCrlf,
    autoSetupMerge,
    disambiguate,
    checkStat,
  ] = await Promise.all([
    findFirstValuelessEntry(ctx, 'core', undefined, CORE_STRING_KEYS),
    findFirstInvalidCompression(ctx),
    findFirstInvalidBoolean(ctx, 'core', undefined, CORE_BOOLEAN_KEYS),
    findFirstInvalidLogAllRefUpdates(ctx),
    findFirstInvalidAutoCrlf(ctx),
    findFirstInvalidSafeCrlf(ctx),
    findFirstInvalidAutoSetupMerge(ctx),
    findFirstInvalidDisambiguate(ctx),
    findFirstInvalidCheckStat(ctx),
  ]);
  return [
    str === undefined ? undefined : { kind: 'valueless', line: str.line, entry: str },
    comp === undefined ? undefined : { kind: 'compression', line: comp.line, entry: comp },
    boolCore === undefined ? undefined : { kind: 'boolean', line: boolCore.line, entry: boolCore },
    logAllRefUpdates === undefined
      ? undefined
      : { kind: 'boolean', line: logAllRefUpdates.line, entry: logAllRefUpdates },
    autoCrlf === undefined ? undefined : { kind: 'boolean', line: autoCrlf.line, entry: autoCrlf },
    safeCrlf === undefined ? undefined : { kind: 'boolean', line: safeCrlf.line, entry: safeCrlf },
    autoSetupMerge === undefined
      ? undefined
      : { kind: 'boolean', line: autoSetupMerge.line, entry: autoSetupMerge },
    disambiguate === undefined
      ? undefined
      : { kind: 'enum', line: disambiguate.line, entry: disambiguate },
    checkStat === undefined ? undefined : { kind: 'enum', line: checkStat.line, entry: checkStat },
  ];
};

/** `branch.autoSetupRebase`: git dies on a valueless entry and on any value outside its literals. */
const autoSetupRebaseCandidates = async (
  ctx: Context,
): Promise<ReadonlyArray<EagerCandidate | undefined>> => {
  const [valueless, malformed] = await Promise.all([
    findFirstValuelessEntry(ctx, 'branch', undefined, ['autosetuprebase']),
    findFirstInvalidAutoSetupRebase(ctx),
  ]);
  return [
    valueless === undefined
      ? undefined
      : { kind: 'valueless', line: valueless.line, entry: valueless },
    malformed === undefined ? undefined : { kind: 'enum', line: malformed.line, entry: malformed },
  ];
};

export const throwFormatRefusal = (refusal: RepositoryFormatRefusal): never => {
  if (refusal.kind === 'version') throw repositoryFormatVersionUnsupported(refusal.version);
  throw repositoryExtensionsUnsupported(refusal.version, refusal.extensions);
};

/**
 * The ownership gate: `implicitBare` refuses ahead of `untrusted` — the one
 * measured ordering between the two — and `trustedDirectories` does not lift
 * the implicit-bare refusal. `foreignPath` is passed only when it is present
 * AND differs from `path`, so a reported value always names a directory
 * OTHER than the one `path` already names. Both reads are synchronous: the
 * layout is frozen at open time, so this is no I/O and no per-command cost.
 */
const assertTrusted = (ctx: Context, path: FilePath): void => {
  if (ctx.layout.implicitBare === true) throw implicitBareRepository(ctx.layout.gitDir);
  if (ctx.layout.untrusted === true) {
    const { foreignPath } = ctx.layout;
    const foreign =
      foreignPath !== undefined && foreignPath !== path ? (foreignPath as FilePath) : undefined;
    throw dubiousOwnership(path, foreign);
  }
};

/**
 * The acceptance tier: a repository the gates below reject is not operated on at
 * all. Every verb except the four surviving `config` read verbs takes this or
 * `assertOperationalRepository`.
 *
 * Insertion point: the ownership gate's `implicitBare` and `untrusted` arms land
 * ABOVE the format arm, and their relative order is that gate's to decide rather
 * than this one's.
 */
export const assertAcceptedRepository = async (ctx: Context): Promise<FilePath> => {
  const root = await assertRepository(ctx);
  return assertTrustedAndFormat(ctx, root);
};

/** `assertTrusted` plus the format-version refusal, both synchronous/zero-I/O — shared by `assertAcceptedRepository` and the memoised operational verdict below. */
const assertTrustedAndFormat = (ctx: Context, root: FilePath): FilePath => {
  assertTrusted(ctx, root);
  const refusal = ctx.layout.formatRefusal;
  if (refusal !== undefined) throwFormatRefusal(refusal);
  return root;
};

/**
 * The config-derived half of the operational gate:
 * `assertDiscoveryBooleansValid`, `assertTrusted`, the format-version
 * refusal, and `assertEagerConfigValid` — plus the resolved repo root. Pure
 * given `ctx.layout` (frozen at open time) and the token stream
 * `config-read.ts` already caches per Context, so a second command against
 * the SAME, unchanged Context does not re-run the eight finder walks —
 * `assertOperationalRepository`, below, memoises this via
 * `memoizeGateVerdict` (defined in `config-read.ts`, alongside
 * `invalidateConfigCache`, so the memo drops whenever that invalidator
 * fires without this module importing it back). `hasUsableHead` is
 * deliberately OUTSIDE the memo — it is what notices an externally deleted
 * or rewritten HEAD between two commands on the same Context.
 */
const computeGateVerdict = async (ctx: Context): Promise<FilePath> => {
  const root = assertTrustedAndFormat(ctx, await assertDiscoveryAndRoot(ctx));
  await assertEagerConfigValid(ctx);
  return root;
};

/**
 * The operational entry point: confirm the repository is accepted AND that
 * the `[core]` section passes full validation, then return the repo root.
 * Operational commands take this; the config porcelain stays on the bare
 * `assertRepository` so it survives a valueless or invalid `[core]` entry
 * (git's split). Three named steps, in order:
 *
 * 1. `hasUsableHead` — runs fresh on every call; the one part of this gate
 *    that must notice a HEAD change made outside `updateConfig*`.
 * 2. `openConfigEpoch` — the one `stat` of `.git/config` this command pays;
 *    everything downstream this command reads config through is served
 *    from the entry it trusts.
 * 3. The memoised verdict — served from the per-session memo, re-derived
 *    only when the epoch just re-keyed it.
 *
 * The two steps are never parallelised: a `stat` of config ahead of the HEAD
 * check would read a non-repository's config before refusing it.
 */
export const assertOperationalRepository = async (ctx: Context): Promise<FilePath> => {
  await assertUsableHeadAndOpenEpoch(ctx);
  const root = await memoizeGateVerdict(ctx, computeGateVerdict);
  await assertWorktreeCoreBooleansValid(ctx);
  return root;
};

/**
 * A work-tree builtin's own config callback: the boolean keys it reads, all under one
 * subsectionless section, and the builtin it names when there is no work tree.
 */
export interface CommandBooleanKeys {
  readonly section: string;
  readonly keys: ReadonlyArray<string>;
  readonly operation: string;
}

/**
 * `assertOperationalRepository` for a work-tree builtin whose config callback
 * validates its own boolean keys. Setup's refusals (`core.bare`, ownership,
 * format) come first, then git's `setup_work_tree` (`NEED_WORK_TREE`), and only
 * then the builtin reads its config: `git_checkout_config` reads its keys in
 * the same file-order pass as `git_default_config`, so a bad command key and a
 * bad eager key race by line — the lower one is named.
 *
 * `otherKeys` are the callback's non-boolean keys, raced in the same pass.
 *
 * Setup runs un-memoized, as the settings-first tier runs it. The hit path then
 * pays one scan of the command keys over the cached token stream and leaves the
 * shared gate memo untouched; only a bad command key re-derives the eager
 * winner un-memoized, to pick the lower line.
 */
export const assertOperationalRepositoryWithCommandKeys = (
  ctx: Context,
  command: CommandBooleanKeys,
  otherKeys: ReadonlyArray<RefusalFinder> = [],
): Promise<FilePath> =>
  assertOperationalRepositoryWithFinders(ctx, {
    finders: [commandKeyFinder(command), ...otherKeys],
    workTree: command.operation,
  });

const commandKeyFinder =
  (command: CommandBooleanKeys): RefusalFinder =>
  async (ctx) => {
    const invalid = await findFirstInvalidBoolean(ctx, command.section, undefined, command.keys);
    return invalid === undefined
      ? undefined
      : { kind: 'boolean', line: invalid.line, entry: invalid };
  };

/** A config pass over one command's own keys; a hit races the eager config by line. */
export type RefusalFinder = (ctx: Context) => Promise<EagerCandidate | undefined>;

export interface FinderGate {
  readonly finders: ReadonlyArray<RefusalFinder>;
  /** `requireWorkTree` runs under this operation name before any config pass. */
  readonly workTree?: string;
  /** `assertRepoSettingsValid` runs after the work-tree check. */
  readonly settingsFirst?: true;
  /** `race` (default): a finder hit and the eager winner compete by line. `after-eager`: the eager gate runs first. */
  readonly order?: 'race' | 'after-eager';
}

/** The lowest-line refusal among `finders`, or `undefined` when every one passes. */
export const firstRefusal = async (
  ctx: Context,
  finders: ReadonlyArray<RefusalFinder>,
): Promise<EagerCandidate | undefined> => {
  const hits = await Promise.all(finders.map((finder) => finder(ctx)));
  return hits.reduce<EagerCandidate | undefined>(pickLowerLine, undefined);
};

/**
 * `assertOperationalRepository` for a builtin that reads extra config keys of
 * its own: setup's refusals, the optional work-tree and settings tiers, then
 * the finders. Setup runs un-memoized. A raced hit re-derives the eager winner
 * un-memoized to pick the lower line, and a hit leaves the shared gate memo
 * untouched.
 */
export const assertOperationalRepositoryWithFinders = async (
  ctx: Context,
  gate: FinderGate,
): Promise<FilePath> => {
  await assertUsableHeadAndOpenEpoch(ctx);
  assertTrustedAndFormat(ctx, await assertDiscoveryAndRoot(ctx));
  if (gate.workTree !== undefined) requireWorkTree(ctx, gate.workTree);
  if (gate.settingsFirst === true) await assertRepoSettingsValid(ctx);
  if (gate.order !== 'after-eager') await refuseRaced(ctx, gate.finders);
  const root = await memoizeGateVerdict(ctx, computeGateVerdict);
  if (gate.order === 'after-eager') await refuseAfterEager(ctx, gate.finders);
  await assertWorktreeCoreBooleansValid(ctx);
  return root;
};

const refuseRaced = async (ctx: Context, finders: ReadonlyArray<RefusalFinder>): Promise<void> => {
  const hit = await firstRefusal(ctx, finders);
  if (hit === undefined) return;
  throwEagerCandidate(earlierOf(hit, await selectEagerCandidate(ctx)));
};

const refuseAfterEager = async (
  ctx: Context,
  finders: ReadonlyArray<RefusalFinder>,
): Promise<void> => {
  const hit = await firstRefusal(ctx, finders);
  if (hit !== undefined) throwEagerCandidate(hit);
};

const earlierOf = (command: EagerCandidate, eager: EagerCandidate | undefined): EagerCandidate =>
  // Stryker disable next-line EqualityOperator: equivalent — the two entries come from distinct config lines, so `<` and `<=` never disagree.
  eager !== undefined && eager.line < command.line ? eager : command;

const assertUsableHeadAndOpenEpoch = async (ctx: Context): Promise<void> => {
  await assertGitDirUsable(ctx);
  await openConfigEpoch(ctx);
};

/**
 * `assertOperationalRepository` for a builtin whose prologue runs
 * `prepare_repo_settings` before it reads its config (`cmd_status`,
 * `cmd_commit`): setup's refusals, then the repo-settings class, then the
 * eager `[core]` validation — so a malformed `core.packedGitLimit` is named
 * ahead of a malformed `core.ignoreCase` on an earlier line.
 */
export const assertOperationalRepositorySettingsFirst = async (ctx: Context): Promise<FilePath> => {
  await assertUsableHeadAndOpenEpoch(ctx);
  assertTrustedAndFormat(ctx, await assertDiscoveryAndRoot(ctx));
  await assertRepoSettingsValid(ctx);
  const root = await memoizeGateVerdict(ctx, computeGateVerdict);
  await assertWorktreeCoreBooleansValid(ctx);
  return root;
};

const WORKTREE_BOOLEAN_KEYS: ReadonlyArray<string> = [
  'sparsecheckout',
  'sparsecheckoutcone',
  'filemode',
  'trustctime',
];
const WORKTREE_GATED_KEYS: ReadonlySet<string> = new Set([
  ...WORKTREE_BOOLEAN_KEYS,
  CHECK_STAT_KEY,
]);

/** The refusal git meets first in `config.worktree`, in file order across the gated keys. */
const firstWorktreeRefusal = async (
  ctx: Context,
  path: string,
): Promise<EagerCandidate | undefined> => {
  const [valueless, boolean, sparse, checkStat] = await Promise.all([
    findFirstValuelessEntryAt(ctx, path, 'core', undefined, [CHECK_STAT_KEY]),
    findFirstInvalidBooleanAt(ctx, path, 'core', WORKTREE_BOOLEAN_KEYS),
    findFirstInvalidBooleanAt(ctx, path, 'sparse', SPARSE_BOOLEAN_KEYS),
    findFirstInvalidCheckStatAt(ctx, path),
  ]);
  const candidates: ReadonlyArray<EagerCandidate | undefined> = [
    valueless === undefined
      ? undefined
      : { kind: 'valueless', line: valueless.line, entry: valueless },
    boolean === undefined ? undefined : { kind: 'boolean', line: boolean.line, entry: boolean },
    sparse === undefined ? undefined : { kind: 'boolean', line: sparse.line, entry: sparse },
    checkStat === undefined ? undefined : { kind: 'enum', line: checkStat.line, entry: checkStat },
  ];
  return candidates.reduce<EagerCandidate | undefined>(pickLowerLine, undefined);
};

/**
 * git's `git_default_core_config` dies on a bad `core.filemode`, `core.trustctime`
 * or `core.checkstat`, and `repo_config_get_bool` on a bad sparse key, wherever the
 * layered config holds them. The local scope is covered by the memoised eager gate;
 * this covers `config.worktree`, kept outside the memo because that verdict is
 * keyed on the local file only. The cached sections decide cheaply whether any gated key
 * is present; only then is the file re-read and resolved. `core.ignorecase`
 * in the worktree file is not checked here.
 */
export const assertWorktreeCoreBooleansValid = async (ctx: Context): Promise<void> => {
  if (!(await isWorktreeConfigExtensionOn(ctx))) return;
  const sections = await readActiveWorktreeSections(ctx);
  const gated = [
    ...coreKeyEntries(sections, WORKTREE_GATED_KEYS),
    ...sectionKeyEntries(sections, 'sparse', SPARSE_GATED_KEYS),
  ];
  if (gated.length === 0) return;
  const refusal = await firstWorktreeRefusal(ctx, resolveWorktreeScopePath(ctx, { active: true }));
  if (refusal !== undefined) throwEagerCandidate(refusal);
};

/**
 * git's `setup_work_tree()`: refuse when the work-tree config is bogus, then
 * when there is no work tree. Returns the work tree so callers stop reading
 * it unguarded — the compiler enforces that every work-tree read downstream
 * of this call is reached only once a work tree is proven to exist.
 *
 * Synchronous: unlike the config-driven `isBare`/`assertNotBare` this
 * replaces, the layout is already resolved at open time, so no config read
 * (and no `await`) is needed here.
 */
export const requireWorkTree = (ctx: Context, operation: string): string => {
  if (ctx.layout.workTreeConfigBogus === true) throw workTreeConfigInvalid(ctx.layout.gitDir);
  const workDir = ctx.layout.workDir;
  if (workDir === undefined) throw workTreeRequired(operation);
  return workDir;
};

/**
 * HEAD resolved through the ref backend — the seam every other ref read
 * already uses. Verdict: bug, fixed here — this used to read `<gitDir>/HEAD`
 * as a raw file directly, which answers with a reftable stub instead of the
 * real value once the backend is reftable; deferring to `getRefStore` like
 * every other ref closes that gap. Missing → REF_NOT_FOUND.
 */
export const readHeadRaw = async (ctx: Context): Promise<HeadState> => {
  const result = await getRefStore(ctx).resolveDirect(HEAD_REF);
  if (result.kind === 'missing') throw refNotFound(HEAD_REF);
  return result;
};

/** The current branch's full ref when HEAD is symbolic; `undefined` when detached. */
export const branchRefFromHead = (head: HeadState): RefName | undefined =>
  head.kind === 'symbolic' ? head.target : undefined;

/** `branchRefFromHead(readHeadRaw(ctx))` — the current branch's full ref, or `undefined` when detached. */
export const currentBranchRef = async (ctx: Context): Promise<RefName | undefined> =>
  branchRefFromHead(await readHeadRaw(ctx));

const REBASE_MERGE_DIR = 'rebase-merge';
const REBASE_APPLY_DIR = 'rebase-apply';
/** `rebase-apply/` is shared with `am`, which marks itself with this file. */
const APPLYING_MARKER = 'applying';

/**
 * git's `wt_status_check_rebase`: a rebase is in progress while `rebase-merge/` exists, or
 * `rebase-apply/` exists without the `applying` file an `am` leaves. `REBASE_HEAD` is not
 * the marker — it outlives the rebase.
 */
export const rebaseStateExists = async (ctx: Context): Promise<boolean> => {
  const gitDir = ctx.layout.gitDir;
  if (await ctx.fs.exists(`${gitDir}/${REBASE_MERGE_DIR}`)) return true;
  if (!(await ctx.fs.exists(`${gitDir}/${REBASE_APPLY_DIR}`))) return false;
  return !(await ctx.fs.exists(`${gitDir}/${REBASE_APPLY_DIR}/${APPLYING_MARKER}`));
};

/** An `am` leaves `rebase-apply/applying`; git's rebase refuses it before any other marker. */
export const amInProgress = (ctx: Context): Promise<boolean> =>
  ctx.fs.exists(`${ctx.layout.gitDir}/${REBASE_APPLY_DIR}/${APPLYING_MARKER}`);

/** git's `MERGE_HEAD` is a file beside the ref backend; every other marker is a root ref. */
const markerPresent = (ctx: Context, name: RefName): Promise<boolean> =>
  isPseudoRef(name) ? ctx.fs.exists(`${ctx.layout.gitDir}/${name}`) : rootRefExists(ctx, name);

const markerProbe =
  (name: string) =>
  (ctx: Context): Promise<boolean> =>
    markerPresent(ctx, name as RefName);

const PENDING_MARKERS: ReadonlyArray<{
  readonly present: (ctx: Context) => Promise<boolean>;
  readonly operation: PendingOperation;
}> = [
  { present: markerProbe(MERGE_HEAD), operation: MERGE },
  { present: markerProbe(CHERRY_PICK_HEAD), operation: CHERRY_PICK },
  { present: markerProbe(REVERT_HEAD), operation: REVERT },
  { present: rebaseStateExists, operation: REBASE },
];

/** A command that refuses to start under some in-progress operation markers. */
export type MarkerGuardedCommand = 'merge' | 'pull' | 'rebase' | 'replay';

const MARKER_PRESENT: Readonly<Record<PendingOperation, (ctx: Context) => Promise<boolean>>> = {
  [MERGE]: markerProbe(MERGE_HEAD),
  [CHERRY_PICK]: markerProbe(CHERRY_PICK_HEAD),
  [REVERT]: markerProbe(REVERT_HEAD),
  [REBASE]: rebaseStateExists,
  [AM]: amInProgress,
};

/** git's per-command marker checks, in git's order. */
const REFUSING_MARKERS: Readonly<Record<MarkerGuardedCommand, ReadonlyArray<PendingOperation>>> = {
  merge: [MERGE, CHERRY_PICK],
  pull: [MERGE],
  rebase: [AM, REBASE],
  replay: [REBASE],
};

export const assertNoRefusingMarker = async (
  ctx: Context,
  command: MarkerGuardedCommand,
): Promise<void> => {
  const row = REFUSING_MARKERS[command];
  const present = await Promise.all(row.map((operation) => MARKER_PRESENT[operation](ctx)));
  const found = row.find((_, at) => present[at] === true);
  if (found !== undefined) throw operationInProgress(found);
};

/**
 * Reject mutations when an in-progress operation has left a marker file behind.
 * Catches the four standard markers; first match in PENDING_MARKERS order wins
 * (MERGE_HEAD beats the rest), but the existence checks fan out in parallel.
 *
 * Pass `except` (a single operation or a list) to skip those markers — used by
 * `commit` to allow the resolving commit of a conflicted merge / cherry-pick,
 * and by `add` to allow staging the resolution of any in-progress operation.
 */
export const assertNoPendingOperation = async (
  ctx: Context,
  options: { readonly except?: PendingOperation | ReadonlyArray<PendingOperation> } = {},
): Promise<void> => {
  const except = options.except;
  const isExcepted = (op: PendingOperation): boolean =>
    Array.isArray(except) ? except.includes(op) : except === op;
  const flags = await Promise.all(PENDING_MARKERS.map((m) => m.present(ctx)));
  // Stryker disable next-line EqualityOperator: equivalent — relaxing the bound to `i <= length` adds one iteration at `i === PENDING_MARKERS.length`, where `PENDING_MARKERS[i]` is `undefined`; the `marker === undefined` guard below immediately `continue`s, so no extra check or throw occurs.
  for (let i = 0; i < PENDING_MARKERS.length; i += 1) {
    const marker = PENDING_MARKERS[i];
    if (marker === undefined) continue;
    if (isExcepted(marker.operation)) continue;
    if (flags[i] === true) throw operationInProgress(marker.operation);
  }
};
