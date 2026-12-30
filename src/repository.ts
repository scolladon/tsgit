import { createCachingIndexResolver } from './adapters/snapshot-resolvers/caching-index-resolver.js';
import { createCachingTreeResolver } from './adapters/snapshot-resolvers/caching-tree-resolver.js';
import { createClearingIndexResolver } from './adapters/snapshot-resolvers/clearing-index-resolver.js';
import { createCounterGenerationView } from './adapters/snapshot-resolvers/counter-generation-view.js';
import { createFsWorkdirEnumerator } from './adapters/snapshot-resolvers/fs-workdir-enumerator.js';
import { createInMemoryWriteEventBus } from './adapters/snapshot-resolvers/in-memory-write-event-bus.js';
import { createRawIndexResolver } from './adapters/snapshot-resolvers/raw-index-resolver.js';
import { createRawTreeResolver } from './adapters/snapshot-resolvers/raw-tree-resolver.js';
import { createSingleFlightIndexResolver } from './adapters/snapshot-resolvers/single-flight-index-resolver.js';
import * as commands from './application/commands/index.js';
import * as primitives from './application/primitives/index.js';
import { gitPathSyntaxOf } from './application/primitives/internal/git-path-syntax.js';
import { invalidateShallowSet } from './application/primitives/internal/shallow-set.js';
import { lockSuffix } from './application/primitives/path-layout.js';
import { invalidateIndexCache } from './application/primitives/read-index.js';
import { disposePackRegistry } from './application/primitives/read-object.js';
import {
  createSnapshotFactory,
  type SnapshotFactory,
} from './application/primitives/snapshot/snapshot-factory.js';
import { disposeAdapters } from './dispose-adapters.js';
import { repositoryDisposed } from './domain/commands/error.js';
import type { ConcurrencyLimits } from './domain/concurrency/derive-limits.js';
import type { StatTreeDiff, TreeDiff } from './domain/diff/index.js';
import { unsupportedOperation } from './domain/error.js';
import { configFor } from './domain/objects/hash-config.js';
import type { CommandRunner } from './ports/command-runner.js';
import type { Compressor } from './ports/compressor.js';
import {
  type Context,
  createSession,
  type RepositoryConfig,
  type RepositoryLayout,
} from './ports/context.js';
import type { EnvReader } from './ports/env-reader.js';
import type { FileSystem } from './ports/file-system.js';
import type { FilenameProbe } from './ports/filename-probe.js';
import type { HashService } from './ports/hash-service.js';
import type { HookRunner } from './ports/hook-runner.js';
import type { HttpTransport } from './ports/http-transport.js';
import { type Logger, wrapLoggerSanitizer } from './ports/logger.js';
import type { ProgressReporter } from './ports/progress-reporter.js';
import type { PromisorRemote } from './ports/promisor.js';
import type { SshTransport } from './ports/ssh-channel.js';
import { noopProgress } from './progress.js';
import { composeAdapters, isFirstPartyFs } from './repository/compose-adapters.js';
import { deepFreeze } from './repository/deep-freeze.js';
import { defaultCwd } from './repository/default-cwd.js';
import type { RepositoryLayoutInput } from './repository/layout-input.js';
import { layoutRootsOf } from './repository/layout-roots.js';
import {
  createAlternatePathProbe,
  createObjectSourceAccess,
} from './repository/object-source-access.js';
import { resolveAlgorithm } from './repository/resolve-algorithm.js';
import { validateOptions } from './repository/validate-options.js';
import { createWorktreeFs } from './repository/worktree-fs.js';
import { wrapFsValidator } from './repository/wrap-fs-validator.js';
import { wrapTransportValidator } from './repository/wrap-transport-validator.js';

/**
 * Compute the config-scope paths and their locks that the FS validator must let escape
 * the workDir guard. Each adapter call is wrapped because the browser adapter
 * throws `UNSUPPORTED_OPERATION` on these methods — a thrown method just
 * means the scope is unavailable on this adapter, not a fatal error.
 */
const computeConfigScopePaths = (fs: FileSystem): ReadonlyArray<string> => {
  const paths: string[] = [];
  const safe = (fn: () => string): string | undefined => {
    try {
      return fn();
    } catch {
      return undefined;
    }
  };
  const home = safe(() => fs.homedir());
  const xdg = safe(() => fs.xdgConfigHome());
  const system = safe(() => fs.systemConfigPath());
  if (home !== undefined) paths.push(`${home}/.gitconfig`);
  if (xdg !== undefined) paths.push(`${xdg}/git/config`);
  if (system !== undefined && system.length > 0) paths.push(system);
  // A write of a scope goes through its lock, which sits beside it.
  return paths.flatMap((path) => [path, `${path}${lockSuffix}`]);
};

/**
 * Helper that strips the leading `Context` parameter from a function type so
 * the bound version on `Repository` exposes the user-facing signature.
 */
type BindCtx<F> = F extends (ctx: Context, ...rest: infer A) => infer R ? (...args: A) => R : never;

/**
 * User-facing options passed to `openRepository`. Subset of the design's
 * `OpenRepositoryOptions` that this Step 3 implementation honors. Every field
 * is optional; the facade fills sensible defaults. Field-level validation runs
 * eagerly before the Repository is returned.
 */
export interface OpenRepositoryOptions {
  /** Working directory. Default: `process.cwd()` on Node, `'/'` on browser/memory. */
  readonly cwd?: string;
  /**
   * Explicit git directory — the argument equivalent of git's `--git-dir`.
   * Relative values resolve against `cwd`. Supplying it skips discovery
   * entirely.
   */
  readonly gitDir?: string;
  /**
   * Explicit working tree — the argument equivalent of git's `--work-tree`.
   * Relative values resolve against `cwd`. Overrides `core.bare` and
   * `core.worktree`.
   */
  readonly workDir?: string;
  /**
   * Explicit shared/common git directory — the argument equivalent of git's
   * `GIT_COMMON_DIR`. Relative values resolve against `cwd`. No environment
   * variable is ever read.
   *
   * What follows it: objects, `packed-refs`, shared refs and their reflogs,
   * `config`, `shallow`, `info/exclude`, `info/attributes`, `hooks/`, the
   * commit-graph, the midx and `worktrees/`. Per-worktree state stays at
   * `gitDir`: `HEAD`, `index`, `logs/HEAD`, `config.worktree`,
   * `info/sparse-checkout`, the pseudo-refs and
   * `refs/bisect|worktree|rewritten/*`.
   *
   * Precedence: it replaces any on-disk `<gitDir>/commondir` file; the file
   * is not read at all when the argument is given.
   *
   * Bareness: supplying it makes `core.bare` inert and keeps a work tree
   * (the discovered top level on the discovery route, `cwd` on the explicit
   * route), matching git; on the cwd-is-gitdir route it has no bareness
   * effect. The kept work tree becomes a filesystem containment root — so
   * supplying the option, even a degenerate value, can add `cwd` to the
   * root set where the same open without it stayed gitDir-only. An explicit
   * `bare: true` argument wins over this rule and keeps no work tree —
   * over THIS rule only: at a real linked worktree (a `commondir` file, no
   * argument) the file-derived bypass still wins over `bare: true`, as it
   * always has, so adding `commonDir` there is what makes `bare: true`
   * effective.
   *
   * Degenerate value: a value resolving to `gitDir` is accepted and carries
   * the bareness rule, but is not reported on `repo.layout`
   * (`layout.commonDir` is present if and only if it differs from `gitDir`).
   *
   * Inert on bootstrap: when discovery finds no repository, the option is
   * ignored and `init`/`clone` create a normal repository at `cwd`.
   *
   * Unusable values: an override lacking `objects/` or `refs/` makes the
   * discovery route refuse at open with `NOT_A_REPOSITORY` (matching git's
   * exit-128 condition — the walk never falls back to opening a repository
   * with the override dropped); the explicit-`gitDir` route stays lenient
   * and defers the refusal to the first command. The browser's fixed-entry
   * route follows the lenient posture too: its directory branch performs no
   * structural check on the override.
   *
   * WARNING: naming a common dir widens the filesystem containment root set
   * to that subtree, chooses which `config` is authoritative (and therefore
   * which `merge.<driver>.driver` commands, `core.excludesFile` reads,
   * `core.worktree` — which can widen the root set again, up to `/` — hash
   * algorithm and ref backend the repository runs with), and chooses which
   * `hooks/` directory is spawned with the caller's environment. The
   * ownership gate is off on the explicit-`gitDir` route, so
   * `openRepository({ gitDir, commonDir })` against another user's
   * directory is accepted without an ownership check, exactly as
   * `openRepository({ gitDir })` already is. Pass `hooks: false` /
   * `command: false` to close the two code-execution channels. `commonDir`
   * is not a sandbox.
   */
  readonly commonDir?: string;
  /**
   * Force bareness. `true` behaves as `core.bare = true`; `false` as
   * `core.bare = false`. Omit to take the answer from config + layout.
   */
  readonly bare?: boolean;
  /**
   * Absolute directories bounding the discovery walk — the argument
   * equivalent of `GIT_CEILING_DIRECTORIES`. Ignored when `gitDir` is
   * supplied (no walk happens).
   */
  readonly ceilingDirs?: ReadonlyArray<string>;
  /**
   * Hash algorithm for this repository's objects. Default: detected from the
   * repository's own `extensions.objectFormat` when one is declared, else
   * `'sha1'`. Set this explicitly when creating a repository (`init`,
   * `clone`) — a repository being created has no declared format to detect.
   * Disagreeing with the repository's declared format, or with a
   * caller-supplied `hash` adapter's own algorithm, throws
   * `OBJECT_FORMAT_CONFLICT`.
   */
  readonly algorithm?: 'sha1' | 'sha256';
  /** Adapter overrides. Each is optional; missing slots fall back to runtime detection. */
  readonly fs?: FileSystem;
  readonly hash?: HashService;
  readonly compressor?: Compressor;
  readonly transport?: HttpTransport;
  /** Repository config (auth, parallelism, SSRF allowlist, etc.). Frozen via deepFreeze. */
  readonly config?: RepositoryConfig;
  /** Logger for diagnostics. Wrapped to prevent mutation post-construction. */
  readonly logger?: Logger;
  /** Progress reporter; defaults to `noopProgress`. */
  readonly progress?: ProgressReporter;
  /** AbortSignal threaded into every bound method's ctx.signal. */
  readonly signal?: AbortSignal;
  /**
   * Hook runner. Omit to inherit the runtime default (Node wires one; the
   * browser does not). Pass `false` to disable hooks entirely.
   *
   * WARNING: a wired runner spawns `.git/hooks/*` scripts that inherit the
   * full `process.env` of the calling process — including any secrets it
   * holds. Pass `false` when operating on a repository you do not trust.
   */
  readonly hooks?: HookRunner | false;
  /**
   * Custom merge-driver command runner. Omit to inherit the runtime default
   * (Node wires one; the browser does not). Pass `false` to disable external
   * merge drivers — a configured `[merge "<driver>"].driver` then falls back to
   * the built-in merge.
   *
   * WARNING: a wired runner executes the `driver` shell command from
   * `.git/config`, inheriting the calling process's environment. Pass `false`
   * when operating on a repository whose config you do not trust.
   */
  readonly command?: CommandRunner | false;
  /**
   * Opt OUT of adapter validator wrapping for `fs` and `transport`. NEVER set
   * with adapters whose code you do not control; a raw transport receives
   * `config.auth` credentials with no SSRF guard.
   *
   * Does NOT bypass the ownership-trust gate below (`trust` /
   * `trustedDirectories`): that verdict is computed upstream of adapter
   * composition, at layout resolution, so this option cannot reach it.
   */
  readonly unsafeRawAdapters?: boolean;
  /**
   * Trust policy for repositories reached by discovery. Defaults to `'ownership'`:
   * a repository whose metadata is owned by another user is refused, the way
   * git's `safe.directory` refuses it. Ignored on the explicit-`gitDir` route,
   * which is never gated.
   *
   * WARNING: `'always'` disables the ownership check entirely. Following another
   * user's repository metadata is code execution — its `hooks/` are spawned with
   * your environment and its config names shell commands and file reads.
   */
  readonly trust?: 'ownership' | 'always';
  /**
   * Absolute directories trusted regardless of ownership. The single entry `'*'`
   * trusts every repository. A trailing `/*` trusts every path strictly below the
   * prefix, at any depth. Entries are physically resolved on Node and compared
   * lexically on sandboxed adapters; matching is case-sensitive.
   *
   * WARNING: an over-wide entry (`'*'`, or a `/*` prefix near the filesystem root)
   * re-opens exactly what `trust` closes.
   */
  readonly trustedDirectories?: ReadonlyArray<string>;
  /**
   * `'explicit'` refuses a repository whose gitdir was reached by walking into it
   * under a name other than `.git` — an "implicit" repository directory, the shape
   * a planted `evil.git` inside your own checkout takes. Whether the repository is
   * bare plays no part in the condition. Defaults to `'all'`. An explicit `gitDir`
   * argument is always accepted, and `trustedDirectories` does not lift this refusal.
   */
  readonly bareRepositories?: 'all' | 'explicit';
}

/**
 * Internal-runtime fallback set provided by the calling shim — each runtime
 * (`index.node.ts`, `index.browser.ts`, `index.default.ts`) supplies its own
 * pre-built adapter set + layout discovery + hashConfig + deltaCache. The
 * fallback shape stays internal because the user-facing `OpenRepositoryOptions`
 * does not expose these details.
 *
 * @internal
 */
export interface RuntimeFallback {
  readonly fs: FileSystem;
  readonly hash: HashService;
  readonly compressor: Compressor;
  readonly transport: HttpTransport;
  /** Optional runtime-default hook runner (Node supplies one; others omit it). */
  readonly hooks?: HookRunner;
  /** Optional runtime-default command runner (Node supplies one; others omit it). */
  readonly command?: CommandRunner;
  /** Optional runtime-default environment reader (Node supplies one; others omit it). */
  readonly env?: EnvReader;
  /** Optional runtime-default SSH transport (Node supplies one; others omit it). */
  readonly ssh?: SshTransport;
  readonly runtime: 'node' | 'browser' | 'memory';
  readonly layout: RepositoryLayoutInput;
  readonly hashConfig: Context['hashConfig'];
  readonly deltaCache: Context['deltaCache'];
  /**
   * Optional resolved concurrency policy for this host. Absent on runtimes
   * with no machine facts to report (memory, workerd) — `limitFor` falls
   * back to the safe floor in that case.
   */
  readonly concurrency?: ConcurrencyLimits;
  /** The host's native line ending; absent on runtimes whose native ending is `lf`. */
  readonly nativeEol?: Context['nativeEol'];
  /** The host's symlink hop limit; absent on runtimes that take git's non-Linux default. */
  readonly symlinkHopLimit?: Context['symlinkHopLimit'];
  /**
   * Optional explicit overrides for the derived object caches' budgets,
   * built by the entry point from its own option surface. Absent when the
   * entry point exposes no such options (`index.default.ts`) or the caller
   * set none of them — `budgetsFor`/`deltaBaseCacheBudgetFor` derive every
   * default from `deltaCache.maxSize` in that case.
   */
  readonly cacheBudgets?: Context['cacheBudgets'];
  /**
   * Build a raw (adapter-level) `FileSystem` able to reach `worktreePaths`
   * (which may lie outside `workDir`) as well as the repository itself — for the
   * worktree containment escape (R-298). The node shim roots a fresh adapter
   * at the workDir plus exactly the paths asked for; sandboxed
   * runtimes (memory/browser) omit it and fall back to the repo-rooted fs.
   */
  readonly makeWorktreeFs?: (worktreePaths: ReadonlyArray<string>) => FileSystem;
  /**
   * Builds a raw fs rooted at exactly `roots` — the read capability an alternate's
   * objects dir (or the root an alternate path resolves under) is served through.
   * Absent on sandboxed adapters, where the one adapter root is already the bound.
   */
  readonly makeConfinedFs?: (roots: ReadonlyArray<string>) => FileSystem;
  /** Whether the runtime's filesystem reads paths the Windows way (see `Context`). */
  readonly windowsPathSyntax?: boolean;
  /** Whether the runtime's host applies git for Windows' index path rules (see `Context`). */
  readonly windowsIndexPaths?: boolean;
  /** The runtime's existence-only filename probe (see `Context`); absent on sandboxed runtimes. */
  readonly filenameProbe?: FilenameProbe;
}

/**
 * The frozen repository handle returned by `openRepository`. Every command
 * and primitive is bound to a Context constructed at facade-creation time;
 * users never see Context except through `repo.ctx`.
 */
export interface Repository {
  // Tier-1 commands — bound to ctx.
  readonly add: BindCtx<typeof commands.add>;
  readonly archive: BindCtx<typeof commands.archive>;
  readonly blame: BindCtx<typeof commands.blame>;
  /** Nested `repo.branch.{list,create,delete,rename}` namespace. */
  readonly branch: commands.BranchNamespace;
  /** Nested `repo.bundle.{create,verify,listHeads}` namespace. */
  readonly bundle: commands.BundleNamespace;
  readonly catFile: BindCtx<typeof commands.catFile>;
  readonly checkout: BindCtx<typeof commands.checkout>;
  /** Nested `repo.cherryPick.{run,continue,skip,abort}` namespace. */
  readonly cherryPick: commands.CherryPickNamespace;
  readonly clone: BindCtx<typeof commands.clone>;
  readonly commit: BindCtx<typeof commands.commit>;
  /** Nested `repo.config.{get,set,unset,unsetAll,getAll,getRegexp,list,renameSection,removeSection}` (R-181). */
  readonly config: commands.ConfigNamespace;
  // `describe` is overloaded on `contains` (which returns a `NameRevResult`);
  // `BindCtx` only captures the last overload, so the binding is hand-written.
  readonly describe: {
    (
      rev: string | undefined,
      opts: commands.DescribeOptions & { contains: true },
    ): Promise<commands.NameRevResult>;
    (rev?: string, opts?: commands.DescribeOptions): Promise<commands.DescribeResult>;
  };
  // `diff` is overloaded on `withStat`; `BindCtx` only captures the last overload
  // (a TypeScript limitation), so the binding is written by hand to preserve
  // both narrowing paths.
  readonly diff: {
    (opts: commands.DiffOptions & { withStat: true }): Promise<StatTreeDiff>;
    (opts?: commands.DiffOptions): Promise<TreeDiff>;
  };
  readonly fetch: BindCtx<typeof commands.fetch>;
  readonly fetchMissing: BindCtx<typeof commands.fetchMissing>;
  readonly fsck: BindCtx<typeof commands.fsck>;
  readonly grep: BindCtx<typeof commands.grep>;
  readonly init: BindCtx<typeof commands.init>;
  readonly log: BindCtx<typeof commands.log>;
  readonly maintenance: BindCtx<typeof commands.maintenance>;
  /** Nested `repo.merge.{run,continue,abort}` namespace. */
  readonly merge: commands.MergeNamespace;
  readonly mv: BindCtx<typeof commands.mv>;
  readonly nameRev: BindCtx<typeof commands.nameRev>;
  /** Nested `repo.notes.{add,read,list,remove}` namespace. */
  readonly notes: commands.NotesNamespace;
  readonly packObjects: BindCtx<typeof commands.packObjects>;
  readonly packRefs: BindCtx<typeof commands.packRefs>;
  readonly pull: BindCtx<typeof commands.pull>;
  readonly push: BindCtx<typeof commands.push>;
  readonly readFileAt: BindCtx<typeof commands.readFileAt>;
  readonly rangeDiff: BindCtx<typeof commands.rangeDiff>;
  /** Nested `repo.rebase.{run,continue,skip,abort}` namespace. */
  readonly rebase: commands.RebaseNamespace;
  readonly reflog: BindCtx<typeof commands.reflog>;
  /** Nested `repo.remote.{list,add,remove,rename,setUrl,show}` namespace. */
  readonly remote: commands.RemoteNamespace;
  readonly reset: BindCtx<typeof commands.reset>;
  /** Nested `repo.revert.{run,continue,skip,abort}` namespace. */
  readonly revert: commands.RevertNamespace;
  readonly revList: BindCtx<typeof commands.revList>;
  readonly revParse: BindCtx<typeof commands.revParse>;
  readonly rm: BindCtx<typeof commands.rm>;
  readonly shortlog: BindCtx<typeof commands.shortlog>;
  // `show` is overloaded on input arity and `withStat`; `BindCtx` only captures
  // the last overload, so the binding is hand-written to preserve all paths.
  readonly show: {
    (
      rev: ReadonlyArray<string>,
      opts: commands.ShowOptions & { withStat: true },
    ): Promise<ReadonlyArray<commands.ShowResult<StatTreeDiff>>>;
    (
      rev: string | undefined,
      opts: commands.ShowOptions & { withStat: true },
    ): Promise<commands.ShowResult<StatTreeDiff>>;
    (
      rev: ReadonlyArray<string>,
      opts?: commands.ShowOptions,
    ): Promise<ReadonlyArray<commands.ShowResult>>;
    (rev?: string, opts?: commands.ShowOptions): Promise<commands.ShowResult>;
  };
  /** Nested `repo.sparseCheckout.{list,set,add,reapply,disable}` namespace. */
  readonly sparseCheckout: commands.SparseCheckoutNamespace;
  /** Nested `repo.stash.{push,list,apply,pop,drop}` namespace. */
  readonly stash: commands.StashNamespace;
  readonly status: BindCtx<typeof commands.status>;
  /** Nested `repo.submodule.{list,add,init,update,sync,deinit}` namespace. */
  readonly submodule: commands.SubmoduleNamespace;
  /** Nested `repo.tag.{list,create,delete}` namespace. */
  readonly tag: commands.TagNamespace;
  readonly whatchanged: BindCtx<typeof commands.whatchanged>;
  /** Nested `repo.worktree.{list,add,move,remove}` namespace. */
  readonly worktree: commands.WorktreeNamespace;

  // Tier-2 primitives (27) — bound under .primitives.* to keep the top-level
  // surface focused on user-facing commands.
  readonly primitives: {
    readonly abbreviateObjectId: BindCtx<typeof primitives.abbreviateObjectId>;
    readonly bisectMidpoint: BindCtx<typeof primitives.bisectMidpoint>;
    readonly catFileBatch: BindCtx<typeof primitives.catFileBatch>;
    readonly createCommit: BindCtx<typeof primitives.createCommit>;
    readonly commonGitDir: BindCtx<typeof primitives.commonGitDir>;
    readonly diffTrees: BindCtx<typeof primitives.diffTrees>;
    readonly flattenTree: BindCtx<typeof primitives.flattenTree>;
    readonly getRepoRoot: BindCtx<typeof primitives.getRepoRoot>;
    readonly hashBlob: BindCtx<typeof primitives.hashBlob>;
    readonly isIgnored: BindCtx<typeof primitives.isIgnored>;
    readonly mergeBase: BindCtx<typeof primitives.mergeBase>;
    readonly objectSources: BindCtx<typeof primitives.objectSources>;
    readonly readBlob: BindCtx<typeof primitives.readBlob>;
    readonly readIndex: BindCtx<typeof primitives.readIndex>;
    readonly readObject: BindCtx<typeof primitives.readObject>;
    readonly readTree: BindCtx<typeof primitives.readTree>;
    readonly resolveRef: BindCtx<typeof primitives.resolveRef>;
    readonly runHook: BindCtx<typeof primitives.runHook>;
    readonly streamBlob: BindCtx<typeof primitives.streamBlob>;
    readonly updateRef: BindCtx<typeof primitives.updateRef>;
    readonly walkCommits: BindCtx<typeof primitives.walkCommits>;
    readonly walkCommitsByDate: BindCtx<typeof primitives.walkCommitsByDate>;
    readonly walkSubmodules: BindCtx<typeof primitives.walkSubmodules>;
    readonly walkTree: BindCtx<typeof primitives.walkTree>;
    readonly walkWorkingTree: BindCtx<typeof primitives.walkWorkingTree>;
    readonly writeObject: BindCtx<typeof primitives.writeObject>;
    readonly writeTree: BindCtx<typeof primitives.writeTree>;
  };

  /**
   * Lazy snapshot factory wired to the cached resolver stack. Each method
   * returns a `Snapshot` handle that performs no I/O until iterated;
   * in-flight iterations are isolated from concurrent writes by the
   * iteration-stability invariant (R-150).
   */
  readonly snapshot: SnapshotFactory;

  /**
   * The resolved physical layout. Same object as `ctx.layout`; surfaced
   * directly so callers do not reach through `ctx`. Deep-frozen — reading it
   * never throws, mutating it does.
   */
  readonly layout: RepositoryLayout;

  /** The frozen Context backing every binding. Exposed for advanced use. */
  readonly ctx: Context;

  /**
   * Dispose the repository. Aborts `ctx.signal` synchronously, yields a
   * macrotask, then runs `disposeAdapters`. Idempotent. After dispose
   * resolves, every bound method throws `REPOSITORY_DISPOSED`.
   */
  readonly dispose: () => Promise<void>;
}

/**
 * Wave 1 snapshot wiring: bus + view + decorator stack + factory.
 *
 * Note on `bus.emitter`: Wave 1 lands the bus but does NOT yet route
 * `emit('index')` from write primitives (`commands/add`, `commands/commit`,
 * …). That migration is Wave 2 work — each write primitive will gain the
 * emitter as a dependency and invoke `emit(scope)` AFTER the durable
 * write but BEFORE releasing the per-scope lock (the protocol documented
 * in `docs/understand/caching.md`).
 *
 * Until Wave 2 lands, the generation counter stays at 0 and the
 * tier-1 fast path in `CachingIndexResolver` is permanently inactive.
 * Behaviour remains correct: cache hits are still validated via tier-2
 * (stat) and tier-3 (SHA-trailer) on every call. Wave 2 will activate
 * the zero-syscall fast path described in R-150.
 */
const buildSnapshotFactory = (ctx: Context): SnapshotFactory => {
  const view = createCounterGenerationView();
  const bus = createInMemoryWriteEventBus(view);
  const indexResolver = createClearingIndexResolver(
    createSingleFlightIndexResolver(
      createCachingIndexResolver(createRawIndexResolver(), ctx.fs, bus.stream, view),
    ),
  );
  const treeResolver = createCachingTreeResolver(createRawTreeResolver());
  const workdirEnumerator = createFsWorkdirEnumerator();
  return createSnapshotFactory({ ctx, indexResolver, treeResolver, workdirEnumerator });
};

type DisposeState = 'OPEN' | 'DISPOSING' | 'DISPOSED';

/** The subset of `Context` fields that are absent unless explicitly resolved. */
interface OptionalCtxInputs {
  readonly config: RepositoryConfig | undefined;
  readonly logger: Logger | undefined;
  readonly hooks: HookRunner | undefined;
  readonly command: CommandRunner | undefined;
  readonly env: EnvReader | undefined;
  readonly ssh: SshTransport | undefined;
  readonly concurrency: ConcurrencyLimits | undefined;
  readonly nativeEol: Context['nativeEol'];
  readonly symlinkHopLimit: Context['symlinkHopLimit'];
  readonly cacheBudgets: Context['cacheBudgets'];
  readonly windowsPathSyntax: boolean | undefined;
  readonly windowsIndexPaths: boolean | undefined;
  readonly filenameProbe: FilenameProbe | undefined;
}

/**
 * Picks each optional runtime-fallback field into the shape `Context` expects
 * — `exactOptionalPropertyTypes` forbids `{ key: undefined }`, so an absent
 * value must omit the key entirely rather than carry it as `undefined`.
 * Extracted from `openRepository` to keep that function's branching count low.
 */
const buildOptionalCtxFields = (inputs: OptionalCtxInputs) => ({
  ...(inputs.config !== undefined ? { config: inputs.config } : {}),
  ...(inputs.logger !== undefined ? { logger: inputs.logger } : {}),
  ...(inputs.hooks !== undefined ? { hooks: inputs.hooks } : {}),
  ...(inputs.command !== undefined ? { command: inputs.command } : {}),
  ...(inputs.env !== undefined ? { env: inputs.env } : {}),
  ...(inputs.ssh !== undefined ? { ssh: inputs.ssh } : {}),
  ...(inputs.concurrency !== undefined ? { concurrency: inputs.concurrency } : {}),
  ...(inputs.nativeEol !== undefined ? { nativeEol: inputs.nativeEol } : {}),
  ...(inputs.symlinkHopLimit !== undefined ? { symlinkHopLimit: inputs.symlinkHopLimit } : {}),
  ...(inputs.cacheBudgets !== undefined ? { cacheBudgets: inputs.cacheBudgets } : {}),
  ...(inputs.windowsPathSyntax !== undefined
    ? { windowsPathSyntax: inputs.windowsPathSyntax }
    : {}),
  ...(inputs.windowsIndexPaths !== undefined
    ? { windowsIndexPaths: inputs.windowsIndexPaths }
    : {}),
  ...(inputs.filenameProbe !== undefined ? { filenameProbe: inputs.filenameProbe } : {}),
});

/**
 * The hash service to run this repository at. Keeping a service whose
 * `algorithm` disagrees with the resolved format would desynchronise the
 * verifier from `hashConfig` — the same desync `resolveAlgorithm` exists to
 * refuse — so an un-switchable service is a refusal here, exactly as it is in
 * `clone` and `bundleVerify`, rather than a silent downgrade.
 */
const hashForAlgorithm = (service: HashService, algorithm: 'sha1' | 'sha256'): HashService => {
  if (service.algorithm === algorithm) return service;
  const switched = service.withAlgorithm?.(algorithm);
  if (switched === undefined) {
    throw unsupportedOperation(
      'openRepository',
      `the supplied hash service cannot switch to the repository's declared algorithm ${algorithm}`,
    );
  }
  return switched;
};

/**
 * Drop every session-keyed identity cache this module can reach WITHOUT
 * reading through `ctx.fs` (dispose has already begun tearing adapters
 * down) — the config parse cache, the scoped-sections cache it delegates to
 * (see `invalidateConfigCache`'s own docstring), the shallow-set memo, and
 * the parsed-index cache. `ctx.deltaCache` is cleared by the caller
 * directly (it lives ON `ctx`, not behind one of this module's own
 * `WeakMap<Context['session'], …>`s), and every OTHER session-keyed cache
 * in the codebase (the pack registry's parsed-object memo, the commit-graph
 * header cache, the reftable stack cache, …) stays reachable through the
 * `WeakMap` alone once this handle is unreferenced — this function exists to
 * shrink retained memory for a pooling server that disposes idle repos
 * while still holding the handle, not to guarantee zero retention.
 */
const forgetSessionCaches = (ctx: Context): void => {
  primitives.invalidateConfigCache(ctx);
  invalidateShallowSet(ctx);
  invalidateIndexCache(ctx);
};

/** The runtime's host-reaching capabilities: each one bypasses `detected.fs`. */
type HostHooks = Pick<
  RuntimeFallback,
  'makeConfinedFs' | 'makeWorktreeFs' | 'filenameProbe' | 'windowsPathSyntax'
>;

const NO_HOST_HOOKS: HostHooks = {};

/**
 * The host hooks are the runtime's own reach, so they serve only the runtime's own fs: a caller
 * who supplied `opts.fs` bounded every read to it, and a hook would read the host behind its back.
 * Its path syntax is the runtime fs's too: a caller's fs reads paths the POSIX way, as every
 * sandboxed adapter does, whatever host the runtime runs on.
 */
const hostHooksFor = (opts: OpenRepositoryOptions, fallback: RuntimeFallback): HostHooks =>
  opts.fs === undefined ? fallback : NO_HOST_HOOKS;

/**
 * Factory for the Repository handle. The runtime fallback (adapters + layout)
 * is supplied by the calling shim — `openRepository` itself is runtime-agnostic.
 */
export const openRepository = async (
  opts: OpenRepositoryOptions,
  fallback: RuntimeFallback,
): Promise<Repository> => {
  validateOptions(opts);
  const cwd = opts.cwd ?? defaultCwd();
  const detected = composeAdapters(opts, fallback);
  // Containment is rooted at the layout's containment-minimised root set
  // (workDir, gitDir, commonDir — see `layoutRootsOf`), not the user's cwd —
  // when cwd is a sub-directory of the repo, primitives still need to read
  // files anywhere under those roots (e.g., gitDir/HEAD lives at the repo
  // root, not under the sub-directory; a linked worktree's shared state lives
  // under commonDir, outside workDir entirely). The security goal is "no
  // paths outside the repo's own roots."
  const layoutRoots = layoutRootsOf(fallback.layout);
  // First-party adapters (Node/Memory/browser, sourced from the runtime
  // fallback — never a caller-supplied `opts.fs`) already enforce read
  // containment in their OWN read path against this same root set; guarding
  // reads here too would be a redundant check on the hot path. The adapter
  // becomes the single authority for reads; the wrapper keeps guarding every
  // write regardless (it cannot do the write path's realpath escape check,
  // so it is never redundant there).
  const fsIsFirstParty = isFirstPartyFs(detected.fs);
  const adapters =
    opts.unsafeRawAdapters === true
      ? detected
      : {
          ...detected,
          fs: wrapFsValidator(detected.fs, layoutRoots, computeConfigScopePaths(detected.fs), {
            guardReads: !fsIsFirstParty,
          }),
          transport: wrapTransportValidator(detected.transport, opts.config),
        };
  // R-298: a linked worktree lives outside workDir and a worktree Context must
  // reach BOTH the worktree path and the layout roots (workDir/gitDir/commonDir).
  // `worktreeFs` asks the runtime for a raw fs wide enough to reach the worktree
  // paths (the node shim roots a fresh adapter at exactly those roots), then
  // confines it with a multi-root validator to exactly those subtrees (or
  // returns the raw fs when containment is opted out).
  //
  // `hostHooks.makeWorktreeFs`, when present, is ALWAYS a first-party adapter —
  // it is a runtime capability (never something `opts` can supply), so its
  // output carries the same "own read path enforces containment" guarantee
  // `fsIsFirstParty` establishes for `detected.fs`. When absent, `worktreeFs`
  // falls back to `detected.fs` itself, whose provenance is `fsIsFirstParty`.
  const hostHooks = hostHooksFor(opts, fallback);
  const worktreeRawIsFirstParty = hostHooks.makeWorktreeFs !== undefined || fsIsFirstParty;
  const worktreeFs = createWorktreeFs(layoutRoots, (roots) => {
    const raw = hostHooks.makeWorktreeFs?.(roots) ?? detected.fs;
    return opts.unsafeRawAdapters === true
      ? raw
      : wrapFsValidator(raw, roots, computeConfigScopePaths(raw), {
          guardReads: !worktreeRawIsFirstParty,
        });
  });
  // Narrowing is not containment: the raw fs comes from the runtime hook rooted at
  // exactly the alternate's objects dir, so `unsafeRawAdapters` still narrows.
  const pathSyntax = gitPathSyntaxOf(hostHooks);
  const objectSourceAccess = createObjectSourceAccess(
    (objectsDir) => hostHooks.makeConfinedFs?.([objectsDir]) ?? detected.fs,
    pathSyntax,
  );
  const alternatePathProbe = createAlternatePathProbe(
    (root) => hostHooks.makeConfinedFs?.([root]) ?? detected.fs,
    pathSyntax,
  );
  const config = opts.config !== undefined ? deepFreeze({ ...opts.config }) : undefined;
  const controller = new AbortController();
  const signal =
    opts.signal !== undefined
      ? AbortSignal.any([controller.signal, opts.signal])
      : controller.signal;
  // Reconcile the two algorithm channels — the caller's `algorithm` option
  // and the repository's own declared `extensions.objectFormat` — plus a
  // caller-supplied `hash` override's algorithm; a genuine disagreement
  // throws `OBJECT_FORMAT_CONFLICT` (see `resolveAlgorithm`). `adapters.hash`
  // is `opts.hash ?? fallback.hash`: when the caller supplied no override and
  // the resolved algorithm differs from the fallback's own default (the
  // layout declared something the entry point's construction-time option
  // didn't anticipate), swap in a matching service via `withAlgorithm` — a
  // caller-supplied override is never re-instantiated.
  const resolvedAlgorithm = resolveAlgorithm({
    ...(opts.algorithm !== undefined ? { option: opts.algorithm } : {}),
    ...(fallback.layout.objectFormat !== undefined
      ? { declared: fallback.layout.objectFormat }
      : {}),
    ...(opts.hash?.algorithm !== undefined ? { service: opts.hash.algorithm } : {}),
  });
  const hash = hashForAlgorithm(adapters.hash, resolvedAlgorithm);
  // Build ctx incrementally so optional fields (config, logger) are absent
  // when undefined — required by `exactOptionalPropertyTypes: true`.
  const baseCtx = {
    fs: adapters.fs,
    hash,
    compressor: adapters.compressor,
    transport: adapters.transport,
    progress: opts.progress ?? noopProgress,
    // Deep-frozen here — the moment the layout becomes reachable both via
    // ctx.layout and the facade's own `layout` field — so a caller cannot
    // mutate the object every primitive reads. `deepFreeze` short-circuits
    // on an already-frozen object, so this costs nothing on a re-freeze.
    layout: deepFreeze(fallback.layout),
    cwd,
    runtime: fallback.runtime,
    hashConfig: configFor(resolvedAlgorithm),
    deltaCache: fallback.deltaCache,
    signal,
    worktreeFs,
    objectSourceAccess,
    alternatePathProbe,
  };
  const sanitizedLogger = opts.logger !== undefined ? wrapLoggerSanitizer(opts.logger) : undefined;
  // `false` fully disables hooks; otherwise an explicit runner overrides the
  // runtime default (Node supplies one, browser/memory do not).
  const hooks = opts.hooks === false ? undefined : (opts.hooks ?? fallback.hooks);
  // `false` disables external merge drivers; otherwise an explicit runner
  // overrides the runtime default (Node supplies one, browser/memory do not).
  const command = opts.command === false ? undefined : (opts.command ?? fallback.command);
  // The promisor port closes over the very `Context` that carries it. `ctx` is
  // frozen, so the closure captures it through a late-assigned binding —
  // sound because `promisor.fetch` is only ever invoked after this function
  // returns, by which time `promisorCtx` is populated.
  let promisorCtx!: Context;
  const promisor: PromisorRemote = {
    fetch: (oids) => commands.createPromisorRemote(promisorCtx).fetch(oids),
  };
  const ctx: Context = Object.freeze({
    ...baseCtx,
    ...buildOptionalCtxFields({
      config,
      logger: sanitizedLogger,
      hooks,
      command,
      env: fallback.env,
      ssh: fallback.ssh,
      concurrency: fallback.concurrency,
      nativeEol: fallback.nativeEol,
      symlinkHopLimit: fallback.symlinkHopLimit,
      cacheBudgets: fallback.cacheBudgets,
      windowsPathSyntax: hostHooks.windowsPathSyntax,
      windowsIndexPaths: fallback.windowsIndexPaths,
      filenameProbe: hostHooks.filenameProbe,
    }),
    promisor,
    session: createSession(),
  });
  promisorCtx = ctx;

  let state: DisposeState = 'OPEN';
  let disposePromise: Promise<void> | undefined;
  const dispose = async (): Promise<void> => {
    // A repeat call short-circuits here even when the FIRST call's own
    // disposePromise rejected (a faulted pack-handle close, cache release,
    // or adapter teardown below) — dispose is best-effort teardown, so a
    // fault on the first call must not wedge every later call into
    // re-awaiting (and re-surfacing) that same rejected promise forever.
    // The outer try/finally below guarantees `state` reaches 'DISPOSED'
    // whether or not the teardown body threw, which is what makes this
    // fast path reachable on the fault path too, not just the success one.
    if (state === 'DISPOSED') return;
    if (disposePromise !== undefined) return disposePromise;
    state = 'DISPOSING';
    controller.abort(); // synchronous abort — gates every bound method via ctx.signal.aborted
    disposePromise = (async () => {
      try {
        // Macrotask boundary: lets queued I/O callbacks observe the abort and
        // unwind via try/finally before adapters are torn down. setImmediate
        // is preferred when available (Node); setTimeout(0) is the
        // cross-runtime fallback.
        await new Promise<void>((resolve) => {
          if (typeof setImmediate === 'function') setImmediate(resolve);
          else setTimeout(resolve, 0);
        });
        // Pack handles are FileHandles owned by ctx.fs — close them before the
        // fs adapter itself is torn down.
        // A failing pack-handle close must never skip adapter teardown or
        // cache release — a pooling server disposing an idle repo must
        // reclaim this memory even when pack-handle teardown itself faults.
        // Cache release is nested in its OWN try/finally for the same reason:
        // a sync throw from `deltaCache.clear()`/`forgetSessionCaches` must
        // not skip `disposeAdapters` either — both cache release and adapter
        // teardown run unconditionally, in that order, however either one
        // faults.
        try {
          await disposePackRegistry(ctx);
        } finally {
          try {
            ctx.deltaCache.clear();
            forgetSessionCaches(ctx);
          } finally {
            await disposeAdapters(ctx);
          }
        }
      } finally {
        // Unconditional: a faulted teardown still reaches DISPOSED (the
        // fault itself still propagates through this call's own rejected
        // disposePromise — only a LATER call is spared re-surfacing it).
        state = 'DISPOSED';
      }
    })();
    return disposePromise;
  };
  const guard = (): void => {
    // ctx.signal is unconditionally assigned at construction (line above the
    // ctx.freeze) so the non-null assertion is safe. The aborted check is
    // synchronous against `controller.abort()` inside dispose() — atomic gate.
    // A `state !== 'OPEN'` operand would be dead code here: dispose() flips
    // state away from 'OPEN' and calls controller.abort() in the same tick
    // (no await between), so `ctx.signal.aborted` is already true in every
    // non-'OPEN' state — `aborted` alone fully covers the disposed case.
    if (ctx.signal!.aborted) {
      throw repositoryDisposed();
    }
  };

  const snapshot = buildSnapshotFactory(ctx);

  const repo: Repository = Object.freeze({
    snapshot,
    add: ((paths, addOpts) => {
      guard();
      return commands.add(ctx, paths, addOpts);
    }) as Repository['add'],
    archive: ((archiveOpts) => {
      guard();
      return commands.archive(ctx, archiveOpts);
    }) as Repository['archive'],
    blame: ((blamePath, blameOpts) => {
      guard();
      return commands.blame(ctx, blamePath, blameOpts);
    }) as Repository['blame'],
    branch: commands.bindBranchNamespace(ctx, guard),
    bundle: commands.bindBundleNamespace(ctx, guard),
    checkout: ((checkoutOpts) => {
      guard();
      return commands.checkout(ctx, checkoutOpts);
    }) as Repository['checkout'],
    catFile: ((opts) => {
      guard();
      return commands.catFile(ctx, opts);
    }) as Repository['catFile'],
    cherryPick: commands.bindCherryPickNamespace(ctx, guard),
    clone: ((cloneOpts) => {
      guard();
      return commands.clone(ctx, cloneOpts);
    }) as Repository['clone'],
    commit: ((commitOpts) => {
      guard();
      return commands.commit(ctx, commitOpts);
    }) as Repository['commit'],
    config: commands.bindConfigNamespace(ctx, guard),
    describe: ((rev, describeOpts) => {
      guard();
      return commands.describe(ctx, rev, describeOpts);
    }) as Repository['describe'],
    // Overload-preserving binding. The inner cast to `commands.DiffOptions`
    // forwards to the implementation signature; the outer cast restores the
    // public overloads so callers narrow on `format`.
    diff: ((diffOpts?: commands.DiffOptions) => {
      guard();
      return (commands.diff as (c: Context, o: commands.DiffOptions) => Promise<unknown>)(
        ctx,
        diffOpts ?? {},
      );
    }) as Repository['diff'],
    fetch: ((fetchOpts) => {
      guard();
      return commands.fetch(ctx, fetchOpts);
    }) as Repository['fetch'],
    fetchMissing: ((fetchMissingOpts) => {
      guard();
      return commands.fetchMissing(ctx, fetchMissingOpts);
    }) as Repository['fetchMissing'],
    fsck: ((fsckOpts) => {
      guard();
      return commands.fsck(ctx, fsckOpts);
    }) as Repository['fsck'],
    grep: ((grepOpts) => {
      guard();
      return commands.grep(ctx, grepOpts);
    }) as Repository['grep'],
    init: ((initOpts) => {
      guard();
      return commands.init(ctx, initOpts);
    }) as Repository['init'],
    log: ((logOpts) => {
      guard();
      return commands.log(ctx, logOpts);
    }) as Repository['log'],
    maintenance: ((maintenanceOpts) => {
      guard();
      return commands.maintenance(ctx, maintenanceOpts);
    }) as Repository['maintenance'],
    merge: commands.bindMergeNamespace(ctx, guard),
    mv: ((sources, destination, mvOpts) => {
      guard();
      return commands.mv(ctx, sources, destination, mvOpts);
    }) as Repository['mv'],
    nameRev: ((rev, nameRevOpts) => {
      guard();
      return commands.nameRev(ctx, rev, nameRevOpts);
    }) as Repository['nameRev'],
    notes: commands.bindNotesNamespace(ctx, guard),
    packObjects: ((packObjectsOpts) => {
      guard();
      return commands.packObjects(ctx, packObjectsOpts);
    }) as Repository['packObjects'],
    packRefs: (() => {
      guard();
      return commands.packRefs(ctx);
    }) as Repository['packRefs'],
    pull: ((pullOpts) => {
      guard();
      return commands.pull(ctx, pullOpts);
    }) as Repository['pull'],
    push: ((pushOpts) => {
      guard();
      return commands.push(ctx, pushOpts);
    }) as Repository['push'],
    readFileAt: ((rev, path, opts) => {
      guard();
      return commands.readFileAt(ctx, rev, path, opts);
    }) as Repository['readFileAt'],
    rangeDiff: ((rangeDiffOpts) => {
      guard();
      return commands.rangeDiff(ctx, rangeDiffOpts);
    }) as Repository['rangeDiff'],
    rebase: commands.bindRebaseNamespace(ctx, guard),
    reflog: ((reflogOpts) => {
      guard();
      return commands.reflog(ctx, reflogOpts);
    }) as Repository['reflog'],
    remote: commands.bindRemoteNamespace(ctx, guard),
    reset: ((resetOpts) => {
      guard();
      return commands.reset(ctx, resetOpts);
    }) as Repository['reset'],
    revert: commands.bindRevertNamespace(ctx, guard),
    revList: ((opts) => {
      guard();
      return commands.revList(ctx, opts);
    }) as Repository['revList'],
    revParse: ((expression) => {
      guard();
      return commands.revParse(ctx, expression);
    }) as Repository['revParse'],
    rm: ((paths, rmOpts) => {
      guard();
      return commands.rm(ctx, paths, rmOpts);
    }) as Repository['rm'],
    shortlog: ((shortlogOpts) => {
      guard();
      return commands.shortlog(ctx, shortlogOpts);
    }) as Repository['shortlog'],
    show: ((rev, showOpts) => {
      guard();
      return (
        commands.show as (
          c: Context,
          r?: commands.ShowInput,
          o?: commands.ShowOptions,
        ) => Promise<unknown>
      )(ctx, rev, showOpts);
    }) as Repository['show'],
    sparseCheckout: commands.bindSparseCheckoutNamespace(ctx, guard),
    stash: commands.bindStashNamespace(ctx, guard),
    status: ((opts?: commands.StatusOptions) => {
      guard();
      return commands.status(ctx, opts);
    }) as Repository['status'],
    submodule: commands.bindSubmoduleNamespace(ctx, guard),
    tag: commands.bindTagNamespace(ctx, guard),
    whatchanged: ((opts) => {
      guard();
      return commands.whatchanged(ctx, opts);
    }) as Repository['whatchanged'],
    worktree: commands.bindWorktreeNamespace(ctx, guard),
    primitives: Object.freeze({
      abbreviateObjectId: ((id) => {
        guard();
        return primitives.abbreviateObjectId(ctx, id);
      }) as Repository['primitives']['abbreviateObjectId'],
      bisectMidpoint: ((good, bad) => {
        guard();
        return primitives.bisectMidpoint(ctx, good, bad);
      }) as Repository['primitives']['bisectMidpoint'],
      catFileBatch: ((ids, options) => {
        guard();
        return primitives.catFileBatch(ctx, ids, options);
      }) as Repository['primitives']['catFileBatch'],
      createCommit: ((input) => {
        guard();
        return primitives.createCommit(ctx, input);
      }) as Repository['primitives']['createCommit'],
      diffTrees: ((a, b, options) => {
        guard();
        return primitives.diffTrees(ctx, a, b, options);
      }) as Repository['primitives']['diffTrees'],
      flattenTree: ((treeIdOrObject) => {
        guard();
        return primitives.flattenTree(ctx, treeIdOrObject);
      }) as Repository['primitives']['flattenTree'],
      commonGitDir: (() => {
        guard();
        return primitives.commonGitDir(ctx);
      }) as Repository['primitives']['commonGitDir'],
      getRepoRoot: (() => {
        guard();
        return primitives.getRepoRoot(ctx);
      }) as Repository['primitives']['getRepoRoot'],
      hashBlob: ((content, options) => {
        guard();
        return primitives.hashBlob(ctx, content, options);
      }) as Repository['primitives']['hashBlob'],
      isIgnored: ((queries) => {
        guard();
        return primitives.isIgnored(ctx, queries);
      }) as Repository['primitives']['isIgnored'],
      mergeBase: ((commits, options) => {
        guard();
        return primitives.mergeBase(ctx, commits, options);
      }) as Repository['primitives']['mergeBase'],
      objectSources: (() => {
        guard();
        return primitives.objectSources(ctx);
      }) as Repository['primitives']['objectSources'],
      readBlob: ((id, options) => {
        guard();
        return primitives.readBlob(ctx, id, options);
      }) as Repository['primitives']['readBlob'],
      readIndex: (() => {
        guard();
        return primitives.readIndex(ctx);
      }) as Repository['primitives']['readIndex'],
      readObject: ((id, options) => {
        guard();
        return primitives.readObject(ctx, id, options);
      }) as Repository['primitives']['readObject'],
      readTree: ((ref) => {
        guard();
        return primitives.readTree(ctx, ref);
      }) as Repository['primitives']['readTree'],
      resolveRef: ((name, options) => {
        guard();
        return primitives.resolveRef(ctx, name, options);
      }) as Repository['primitives']['resolveRef'],
      runHook: ((name, input) => {
        guard();
        return primitives.runHook(ctx, name, input);
      }) as Repository['primitives']['runHook'],
      streamBlob: ((id, options) => {
        guard();
        return primitives.streamBlob(ctx, id, options);
      }) as Repository['primitives']['streamBlob'],
      updateRef: ((name, newId, options) => {
        guard();
        return primitives.updateRef(ctx, name, newId, options);
      }) as Repository['primitives']['updateRef'],
      walkCommits: ((options) => {
        guard();
        return primitives.walkCommits(ctx, options);
      }) as Repository['primitives']['walkCommits'],
      walkCommitsByDate: ((options) => {
        guard();
        return primitives.walkCommitsByDate(ctx, options);
      }) as Repository['primitives']['walkCommitsByDate'],
      walkSubmodules: ((options) => {
        guard();
        return primitives.walkSubmodules(ctx, options);
      }) as Repository['primitives']['walkSubmodules'],
      walkTree: ((treeIdOrObject, options) => {
        guard();
        return primitives.walkTree(ctx, treeIdOrObject, options);
      }) as Repository['primitives']['walkTree'],
      walkWorkingTree: ((options) => {
        guard();
        return primitives.walkWorkingTree(ctx, options);
      }) as Repository['primitives']['walkWorkingTree'],
      writeObject: ((object) => {
        guard();
        return primitives.writeObject(ctx, object);
      }) as Repository['primitives']['writeObject'],
      writeTree: ((entries) => {
        guard();
        return primitives.writeTree(ctx, entries);
      }) as Repository['primitives']['writeTree'],
    }),
    ctx,
    layout: ctx.layout,
    dispose,
  });
  return repo;
};
