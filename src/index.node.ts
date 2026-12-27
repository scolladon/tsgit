/**
 * Node-runtime entry point. Selected by `package.json` `"exports"` for the
 * `node` condition. Builds the runtime fallback (Node-backed adapters +
 * cwd-walked layout) and forwards every `openRepository(opts)` call to the
 * core factory with the fallback pre-bound.
 */
import type { Stats } from 'node:fs';
import { constants } from 'node:fs/promises';
import * as nodePath from 'node:path';

import { mayHaveLostBytes, realFsOps } from './adapters/node/fs-operations.js';
import { nativeLineEndingFor } from './adapters/node/node-adapter.js';
import { NodeCommandRunner } from './adapters/node/node-command-runner.js';
import { NodeCompressor } from './adapters/node/node-compressor.js';
import { nativeMachineFacts } from './adapters/node/node-concurrency.js';
import { NodeEnvReader } from './adapters/node/node-env-reader.js';
import { NodeFileSystem, readRegularFileSync } from './adapters/node/node-file-system.js';
import { nodeFilenameProbe } from './adapters/node/node-filename-probe.js';
import { NodeHashService } from './adapters/node/node-hash-service.js';
import { NodeHookRunner } from './adapters/node/node-hook-runner.js';
import { NodeHttpTransport } from './adapters/node/node-http-transport.js';
import { NodeSshTransport } from './adapters/node/node-ssh-transport.js';
import { nodeWorktreeFileSystem } from './adapters/node/node-worktree-fs.js';
import { ownedByCallerPredicate } from './adapters/node/owner-predicate.js';
import { nativePolicy } from './adapters/node/path-policy.js';
import {
  runWithinBudget,
  type SyncIoPolicy,
  syncIoPolicyFor,
} from './adapters/node/sync-io-budget.js';
import { deriveLimits } from './domain/concurrency/derive-limits.js';
import { decodeEscapingInvalid } from './domain/objects/encoding.js';
import { configFor } from './domain/objects/hash-config.js';
import type { ObjectContent } from './domain/objects/index.js';
import { createLruCache } from './domain/storage/lru-cache.js';
import { buildCacheBudgets } from './ports/context.js';
import type { LayoutProbe } from './ports/layout-probe.js';
import { canonicalizeTrustedDirectories } from './repository/canonicalize-trusted-directories.js';
import type { RepositoryLayoutInput } from './repository/layout-input.js';
import { layoutRootsOf } from './repository/layout-roots.js';
import {
  type ExplicitLayoutOptions,
  markUnsearchableGitDir,
  resolveLayout,
  syntheticFallbackLayout,
} from './repository/resolve-layout.js';
import { validateOptions } from './repository/validate-options.js';
import {
  type OpenRepositoryOptions,
  openRepository as openRepositoryCore,
  type Repository,
} from './repository.js';

/** The layout probe names a path exactly as the adapter does, or each would judge another directory. */
const { access, lstat, readFile, readlink, realpath, stat } = realFsOps;

const DEFAULT_DELTA_CACHE_BYTES = 16 * 1024 * 1024;
const DEFAULT_DELTA_CACHE_ENTRIES = 65_536;

/**
 * Node-runtime extension to `OpenRepositoryOptions`. Adds `allowInsecureHttp`
 * (forwarded to the Node HTTP transport — separate from the facade-tier
 * `config.allowInsecure` which controls the SSRF guard). Adds delta-cache
 * tuning for callers with non-standard memory budgets.
 */
export interface OpenNodeRepositoryOptions extends OpenRepositoryOptions {
  readonly allowInsecureHttp?: boolean;
  readonly deltaCacheMaxBytes?: number;
  readonly deltaCacheMaxEntries?: number;
  /** Override for the parsed-object memo's entry cap (default: derived from `deltaCacheMaxBytes`). */
  readonly parsedObjectMemoMaxEntries?: number;
  /** Override for the FlatTree cache's own byte valve (default: derived from `deltaCacheMaxBytes`). */
  readonly flatTreeCacheMaxBytes?: number;
  /** Override for the delta-base cache's byte budget (default: `core.deltaBaseCacheLimit`, or git's own default). */
  readonly deltaBaseCacheMaxBytes?: number;
  /**
   * The I/O strategy for cheap, serial filesystem calls (stat, small reads,
   * held-handle reads). Default `'sync-fast-path'`: these run synchronously,
   * under a per-turn budget that yields back to the event loop on its own.
   * Pick `'threadpool'` on a network or otherwise cold filesystem, where a
   * blocking call can stall the loop for milliseconds instead of microseconds.
   */
  readonly io?: 'sync-fast-path' | 'threadpool';
}

/** Node spells a byte of the process directory that is not UTF-8 as U+FFFD; the real path of `.` keeps it. */
const processDirectory = async (): Promise<string> => {
  const directory = process.cwd();
  return mayHaveLostBytes(directory) ? realpath('.') : directory;
};

export const openRepository = async (opts: OpenNodeRepositoryOptions = {}): Promise<Repository> => {
  // This shim strips the five cache-sizing options (deltaCacheMaxBytes,
  // deltaCacheMaxEntries, parsedObjectMemoMaxEntries, flatTreeCacheMaxBytes,
  // deltaBaseCacheMaxBytes) from `coreOpts` before forwarding, so the core's
  // own `validateOptions` re-check in `repository.ts` never sees them — this
  // eager call is the ONLY guard for those five options.
  validateOptions(opts);
  // One sync I/O policy for the whole repository, shared by the layout probe,
  // the main adapter and every worktree adapter built below — never a
  // module-level singleton.
  const syncIo = syncIoPolicyFor(opts.io);
  const canonicalize = createCanonicalize(syncIo);
  const cwd = opts.cwd ?? (await processDirectory());
  // Resolve to the real path (follows symlinks). On macOS, /var/folders/...
  // symlinks to /private/var/folders/..., and the NodeFileSystem's containment
  // check compares against the realpath of paths it operates on. Without
  // resolving here, every operation under a symlinked cwd would be rejected
  // with PERMISSION_DENIED. `canonicalize` falls back to the un-resolved path
  // when realpath fails (init/clone callers legitimately point at a
  // not-yet-existing directory), and reports that outcome via `canonical`.
  const { path: resolvedCwd, canonical: cwdCanonical } = await canonicalize(nodePath.resolve(cwd));
  // Discover layout BEFORE constructing the bounded NodeFileSystem. Layout
  // discovery walks up the parent chain looking for `.git` (a directory OR a
  // gitfile pointer — linked worktree, submodule, `--separate-git-dir`); the
  // bounded FS would reject paths outside its rootDir, preventing the walk
  // from reaching a repo whose root is an ancestor of the user's cwd.
  const { probe: layoutProbe, isPlainDirectory } = createNodeLayoutProbe(syncIo);
  const { layout, canonical: layoutCanonical } = await resolveNodeLayout(
    resolvedCwd,
    opts,
    cwdCanonical,
    layoutProbe,
    canonicalize,
    isPlainDirectory,
  );
  // The layout's roots are trustworthy as pre-resolved ONLY when every
  // realpath performed above — cwd's own AND the layout's own — actually
  // succeeded; a fallback that silently kept an un-resolved path must never
  // be handed down as though it were already canonical.
  const canonical = cwdCanonical && layoutCanonical;
  const roots = layoutRootsOf(layout);
  // The raw adapter is confined to exactly the (containment-minimised) layout
  // roots — wide enough to reach a linked worktree's workDir AND its common
  // dir in one instance, and no wider. A common-ancestor root would admit
  // everything between the roots (and, for a cross-top-level layout, the whole
  // filesystem), and this adapter's realpath containment is the ONLY
  // symlink-aware gate — the facade's multi-root validator above it is purely
  // lexical, so a symlink planted inside a root would read and write through
  // it into the ancestor. Telling the adapter these roots are already resolved
  // (when `canonical`) lets it skip re-realpathing them on its own first call —
  // the containment check itself is unchanged either way, and the flag can only
  // ever skip recomputing the SAME prefixes, never substitute different ones.
  const fs = new NodeFileSystem(roots, {
    pathPolicy: nativePolicy,
    rootsArePreResolved: canonical,
    ...(syncIo !== undefined ? { syncIo } : {}),
  });
  const algorithm = opts.algorithm ?? 'sha1';
  const hash = new NodeHashService(algorithm);
  const compressor = new NodeCompressor();
  const transport = new NodeHttpTransport({
    allowInsecureHttp: opts.allowInsecureHttp ?? false,
  });
  const fallback = {
    fs,
    hash,
    compressor,
    transport,
    hooks: new NodeHookRunner(),
    command: new NodeCommandRunner(),
    env: new NodeEnvReader(),
    ssh: new NodeSshTransport(),
    runtime: 'node' as const,
    layout,
    hashConfig: configFor(algorithm),
    deltaCache: createLruCache<ObjectContent>(
      opts.deltaCacheMaxBytes ?? DEFAULT_DELTA_CACHE_BYTES,
      opts.deltaCacheMaxEntries ?? DEFAULT_DELTA_CACHE_ENTRIES,
    ),
    cacheBudgets: buildCacheBudgets({
      parsedObjectMemoMaxEntries: opts.parsedObjectMemoMaxEntries,
      flatTreeCacheMaxBytes: opts.flatTreeCacheMaxBytes,
      deltaBaseCacheMaxBytes: opts.deltaBaseCacheMaxBytes,
    }),
    concurrency: deriveLimits(nativeMachineFacts()),
    windowsPathSyntax: nativePolicy.windowsSyntax,
    windowsIndexPaths: nativePolicy.windowsSyntax,
    nativeEol: nativeLineEndingFor(process.platform),
    filenameProbe: nodeFilenameProbe,
    makeConfinedFs: (roots: ReadonlyArray<string>): NodeFileSystem =>
      new NodeFileSystem([...roots], {
        pathPolicy: nativePolicy,
        ...(syncIo !== undefined ? { syncIo } : {}),
      }),
    makeWorktreeFs: nodeWorktreeFileSystem(layout.workDir, {
      pathPolicy: nativePolicy,
      ...(syncIo !== undefined ? { syncIo } : {}),
    }),
  };
  // Strip the node-only opts AND `cwd` (we override with the realpath-resolved
  // form) before forwarding so the core sees only its own option surface.
  const {
    cwd: _cwd,
    allowInsecureHttp: _a,
    deltaCacheMaxBytes: _b,
    deltaCacheMaxEntries: _c,
    parsedObjectMemoMaxEntries: _d,
    flatTreeCacheMaxBytes: _e,
    deltaBaseCacheMaxBytes: _f,
    io: _g,
    ...coreOpts
  } = opts;
  return openRepositoryCore({ ...coreOpts, cwd: resolvedCwd }, fallback);
};

/**
 * Stats `p` following symlinks, `undefined` on any error. Without a policy,
 * today's `fs.promises.stat`; with one, `statSync(p, { throwIfNoEntry: false
 * })` under the turn budget — that option already collapses ENOENT AND
 * ENOTDIR to `undefined` without throwing, and every other error is still
 * caught here, exactly like the async arm's `.catch(() => undefined)`.
 */
const statOrUndefined = (
  syncIo: SyncIoPolicy | undefined,
  p: string,
): Promise<Stats | undefined> =>
  syncIo === undefined
    ? stat(p).catch(() => undefined)
    : // Stryker disable next-line ObjectLiteral,BooleanLiteral: equivalent — the trailing `.catch(() => undefined)` swallows any thrown error too, so whether `throwIfNoEntry` suppresses the throw or not, the returned value is `undefined` either way; the option only saves the throw+catch cost.
      runWithinBudget(syncIo.budget, () => syncIo.ops.statSync(p, { throwIfNoEntry: false })).catch(
        () => undefined,
      );

/** `lstat`'s twin of `statOrUndefined` — never follows the final symlink. */
const lstatOrUndefined = (
  syncIo: SyncIoPolicy | undefined,
  p: string,
): Promise<Stats | undefined> =>
  syncIo === undefined
    ? lstat(p).catch(() => undefined)
    : runWithinBudget(syncIo.budget, () =>
        // Stryker disable next-line ObjectLiteral,BooleanLiteral: equivalent — same reasoning as `statOrUndefined` above: the trailing `.catch(() => undefined)` swallows any thrown error too, so the returned value is `undefined` either way.
        syncIo.ops.lstatSync(p, { throwIfNoEntry: false }),
      ).catch(() => undefined);

/**
 * Reads `p` whole, `undefined` on any error. Without a policy, today's
 * `fs.promises.readFile`; with one, the sync fast path's whole-file read —
 * `readRegularFileSync` returns `undefined` for a non-regular or over-cap
 * file, which falls back to the same async read
 * rather than reporting absence (defense in depth: `findLayout` already
 * gates every real call behind an `isFile` stat, but this arm must still
 * behave correctly if ever reached directly).
 */
const readBytesOrUndefined = async (
  syncIo: SyncIoPolicy | undefined,
  p: string,
): Promise<Uint8Array | undefined> => {
  if (syncIo === undefined) return readFile(p).catch(() => undefined);
  const bytes = await runWithinBudget(syncIo.budget, () =>
    readRegularFileSync(syncIo.ops, p, syncIo.maxSyncReadBytes),
  ).catch(() => undefined);
  return bytes ?? readFile(p).catch(() => undefined);
};

/** The decode keeps a leading BOM: git requires `gitdir: ` at byte 0, so stripping it would accept a file git refuses. */
const readUtf8OrUndefined = async (
  syncIo: SyncIoPolicy | undefined,
  p: string,
): Promise<string | undefined> => {
  const bytes = await readBytesOrUndefined(syncIo, p);
  return bytes === undefined ? undefined : decodeEscapingInvalid(bytes);
};

/** The settled shape `LayoutProbe['stat']` resolves to. */
type ProbeStat = Awaited<ReturnType<LayoutProbe['stat']>>;

/**
 * `stat`, lstat-first: `lstat` alone answers correctly for anything that is
 * NOT itself a symlink (a plain file, directory, or absence) — `stat`
 * follows exactly the links `lstat` reports, so escalating only on a
 * confirmed symlink reaches the identical answer at a fraction of the cost
 * on the common, non-symlink path. Every verdict is recorded into
 * `plainDirectories` (a directory that is not itself a link) — the per-open
 * cache `isPlainDirectory` reads, so a caller never has to lstat the SAME
 * path twice to learn what this call already settled.
 */
const lstatFirstStat = async (
  syncIo: SyncIoPolicy | undefined,
  plainDirectories: Map<string, boolean>,
  p: string,
): Promise<ProbeStat> => {
  const link = await lstatOrUndefined(syncIo, p);
  if (link === undefined) return undefined;
  // Stryker disable next-line LogicalOperator: equivalent — the `||` form differs only for a regular file, and gitDirIsDerivable, the sole reader, requires gitDir === <workDir>/.git, which discovery never yields for a file (a gitfile resolves to its target, anything else is refused)
  plainDirectories.set(p, !link.isSymbolicLink() && link.isDirectory());
  if (!link.isSymbolicLink()) {
    return { isDirectory: link.isDirectory(), isFile: link.isFile(), size: link.size };
  }
  const followed = await statOrUndefined(syncIo, p);
  return followed === undefined
    ? undefined
    : { isDirectory: followed.isDirectory(), isFile: followed.isFile(), size: followed.size };
};

/** Errnos meaning "git's `access(X_OK)` would say no": denied, absent, or a non-directory on the way. */
const NOT_SEARCHABLE_ERRNOS: ReadonlySet<string | undefined> = new Set([
  'EACCES',
  'ENOENT',
  'ENOTDIR',
]);

/** An `access` refusal read as git reads it: "no" for the listed errnos, a real fault otherwise. */
const refusalAsVerdict = (err: unknown): false => {
  if (NOT_SEARCHABLE_ERRNOS.has((err as NodeJS.ErrnoException).code)) return false;
  throw err;
};

/** git's `access(path, X_OK)`, on the sync fast path unless the repository opted out of it. */
const searchable = (syncIo: SyncIoPolicy | undefined, p: string): Promise<boolean> =>
  syncIo === undefined
    ? access(p, constants.X_OK).then(() => true, refusalAsVerdict)
    : runWithinBudget(syncIo.budget, () => syncIo.ops.accessSync(p, constants.X_OK)).then(
        () => true,
        refusalAsVerdict,
      );

/**
 * Builds the raw `node:fs/promises`- or sync-`fs`-backed `LayoutProbe`, plus
 * `isPlainDirectory` — a per-open `Map` of every path the probe's `stat` has
 * lstat'ed, answering whether it is a directory that is not itself a
 * symlink. Must stay raw (never routed through a bounded `NodeFileSystem`):
 * the discovery walk climbs above `cwd` looking for `.git`, and a bounded
 * adapter would reject every step outside its own rootDir — this has to run
 * BEFORE that adapter is constructed. `syncIo` is the repository's own
 * policy (or `undefined` for `io: 'threadpool'`) — never module-level state,
 * so a concurrent `openRepository` call under a different `io` option never
 * shares this one's budget, or its `plainDirectories` cache.
 */
const createNodeLayoutProbe = (
  syncIo: SyncIoPolicy | undefined,
): { probe: LayoutProbe; isPlainDirectory: (path: string) => boolean } => {
  const plainDirectories = new Map<string, boolean>();
  return {
    probe: {
      stat: (p) => lstatFirstStat(syncIo, plainDirectories, p),
      readUtf8: (p) => readUtf8OrUndefined(syncIo, p),
      // EINVAL (not a symlink) and ENOENT both collapse to undefined per the
      // port contract — the caller only cares whether usable link text exists.
      readLink: (p) =>
        syncIo === undefined
          ? readlink(p, 'utf8').catch(() => undefined)
          : runWithinBudget(syncIo.budget, () => syncIo.ops.readlinkSync(p, 'utf8')).catch(
              () => undefined,
            ),
      isSearchable: (p) => searchable(syncIo, p),
      isOwnedByCaller: ownedByCallerPredicate({
        // Effective uid, matching the port contract and git's own `geteuid()`.
        callerUid: () => process.geteuid?.() ?? process.getuid?.(),
        ownerUid: async (p) => (await statOrUndefined(syncIo, p))?.uid,
      }),
    },
    isPlainDirectory: (path) => plainDirectories.get(path) === true,
  };
};

/**
 * Builds the realpath-and-outcome helper `resolveNodeLayout` and its callers
 * thread through explicitly — one policy per repository, never module-level
 * state, so a concurrent `openRepository` call under a different `io` option
 * never shares this one's budget. Realpaths `p`, paired with whether that
 * realpath actually succeeded. A not-yet-existing path (the
 * `openRepository`/`init`/`clone` contract) falls back to `p` itself with
 * `canonical: false` — callers must never treat that fallback as an
 * already-resolved root; only a `true` outcome makes `path` safe to hand the
 * adapter as pre-resolved.
 */
const createCanonicalize =
  (syncIo: SyncIoPolicy | undefined) =>
  async (p: string): Promise<{ path: string; canonical: boolean }> => {
    try {
      const real =
        syncIo === undefined
          ? await realpath(p)
          : await runWithinBudget(syncIo.budget, () => syncIo.ops.realpathSync.native(p));
      return { path: real, canonical: true };
    } catch {
      return { path: p, canonical: false };
    }
  };

/** The function `createCanonicalize` returns — threaded as a parameter, never read from module state. */
type Canonicalize = ReturnType<typeof createCanonicalize>;

/**
 * Realpaths every entry of `ceilingDirs`, best-effort — a ceiling that does
 * not (yet) exist falls back to its resolved-but-unresolved form via
 * `canonicalize`'s own fallback, exactly like a not-yet-existing `gitDir`.
 * `undefined` in, `undefined` out, so a caller that omitted the option never
 * pays for the mapping.
 */
const canonicalizeCeilings = async (
  ceilingDirs: ReadonlyArray<string> | undefined,
  canonicalize: Canonicalize,
): Promise<ReadonlyArray<string> | undefined> => {
  if (ceilingDirs === undefined) return undefined;
  const resolved = await Promise.all(ceilingDirs.map((dir) => canonicalize(dir)));
  return resolved.map((entry) => entry.path);
};

/**
 * Realpaths every entry of `trustedDirectories`, best-effort — the same
 * `canonicalize` fallback `canonicalizeCeilings` uses, so an entry with a
 * missing intermediate component correctly fails to match rather than
 * silently matching a lexical prefix. The literal `'*'` is skipped
 * entirely: it must never be realpathed into `<cwd>/*`, which would turn
 * "trust everything" into "trust nothing".
 */

/**
 * Resolve the physical layout for `cwd`: `opts.gitDir`, when given, skips
 * discovery entirely (Stage 1's explicit route); otherwise walk up looking
 * for a `.git` entry or a cwd-is-gitdir match, bounded by `opts.ceilingDirs`
 * (realpathed here so the walk's loop-head comparison stays physical, the
 * same reason `cwd` itself is realpathed above). Either way, apply the
 * config-driven work-tree resolution, then realpath the resolved
 * `gitDir`/`commonDir`/`workDir` — the node adapter confines by realpath, so
 * an unresolved admin or work-tree path would spuriously reject on a
 * symlinked repo root (e.g. macOS's `/var` -> `/private/var`) or a
 * symlinked `core.worktree` target (git resolves `core.worktree`
 * physically; a lexical value here would silently diverge).
 *
 * Physically resolves a relative `core.worktree` join the way git's `chdir`
 * does: symlinks followed, and the target must be a DIRECTORY — git cannot
 * change directory into a regular file, so a file target is the same setup
 * refusal as a missing one (measured: `fatal: cannot chdir to …`).
 */
const nodeLayoutCapabilities = {
  gitDirSpelling: true as const,
  realWorkTreePath: async (p: string): Promise<string | undefined> => {
    try {
      const real = await realpath(p);
      return (await stat(real)).isDirectory() ? real : undefined;
    } catch {
      return undefined;
    }
  },
};

/**
 * Assembles the `ExplicitLayoutOptions` object `resolveLayout` receives,
 * folding in each optional field only when the caller actually set it —
 * `exactOptionalPropertyTypes` forbids the explicit-undefined form. Extracted
 * from `resolveNodeLayout` to keep that function's own branching count low.
 */
const buildLayoutOptions = (
  opts: ExplicitLayoutOptions,
  explicit: Pick<ExplicitLayoutOptions, 'workDir' | 'bare'>,
  ceilingDirs: ReadonlyArray<string> | undefined,
  trustedDirectories: ReadonlyArray<string> | undefined,
): ExplicitLayoutOptions => ({
  ...(opts.gitDir !== undefined ? { gitDir: opts.gitDir } : {}),
  // Stryker disable next-line ConditionalExpression: equivalent — this result feeds `resolveLayout` directly, whose sole reader is `opts.commonDir === undefined` (resolve-layout.ts); a spread `{ commonDir: undefined }` is indistinguishable from an omitted key there.
  ...(opts.commonDir !== undefined ? { commonDir: opts.commonDir } : {}),
  ...explicit,
  ...(ceilingDirs !== undefined ? { ceilingDirs } : {}),
  ...(opts.trust !== undefined ? { trust: opts.trust } : {}),
  ...(trustedDirectories !== undefined ? { trustedDirectories } : {}),
  ...(opts.bareRepositories !== undefined ? { bareRepositories: opts.bareRepositories } : {}),
});

/**
 * Falls back to a synthetic bootstrap layout at `{cwd}/.git` when discovery
 * finds nothing up to the filesystem root AND no explicit `gitDir` was
 * supplied — the `openRepository`/`init`/`clone` contract against a
 * not-yet-existing repository. The fallback honours `opts.bare` /
 * `opts.workDir` (argument tier) but reads NOTHING from disk: discovery
 * already judged there is no repository here, and git never consults the
 * config of a `.git` it rejected. That branch never realpaths its
 * synthesised paths, so it always reports `canonical: false`.
 *
 * The returned `canonical` flag is the AND of every realpath THIS function
 * performed. A `workDir` that came out of discovery is an ancestor of (or
 * equal to) the already-realpathed `cwd`, and an ancestor of a realpath is
 * itself real — so those shapes skip the extra realpath entirely; only the
 * genuinely lexical sources (`core.worktree`, an explicit `opts.workDir`)
 * pay one.
 */
const resolveNodeLayout = async (
  cwd: string,
  opts: ExplicitLayoutOptions,
  cwdCanonical: boolean,
  probe: LayoutProbe,
  canonicalize: Canonicalize,
  isPlainDirectory: (path: string) => boolean,
): Promise<{ layout: RepositoryLayoutInput; canonical: boolean }> => {
  const ceilingDirs = await canonicalizeCeilings(opts.ceilingDirs, canonicalize);
  const trustedDirectories = await canonicalizeTrustedDirectories(
    opts.trustedDirectories,
    async (path) => (await canonicalize(path)).path,
  );
  const explicit = {
    ...(opts.workDir !== undefined ? { workDir: opts.workDir } : {}),
    ...(opts.bare !== undefined ? { bare: opts.bare } : {}),
  };
  const resolved = await resolveLayout(
    probe,
    cwd,
    nativePolicy,
    buildLayoutOptions(opts, explicit, ceilingDirs, trustedDirectories),
    nodeLayoutCapabilities,
  );
  if (resolved === undefined) {
    const gitDir = nodePath.join(cwd, '.git');
    return {
      layout: await markUnsearchableGitDir(
        syntheticFallbackLayout(gitDir, cwd, cwd, explicit, nativePolicy),
        probe,
        nativePolicy,
      ),
      canonical: false,
    };
  }
  const gitDir = await resolveGitDirCanonical(
    cwdCanonical,
    cwd,
    resolved,
    isPlainDirectory,
    canonicalize,
  );
  const commonDirCanonical =
    resolved.commonDir === undefined ? undefined : await canonicalize(resolved.commonDir);
  // Realpathing can collapse a lexically-distinct common dir onto the gitDir
  // (`/tmp` vs `/private/tmp`, case-insensitive filesystems): re-apply the
  // presence-iff-different invariant AFTER canonicalisation, or two spellings
  // of the same directory would leave the field present-and-equal.
  const commonDir =
    commonDirCanonical !== undefined &&
    nativePolicy.normalizeForCompare(commonDirCanonical.path) !==
      nativePolicy.normalizeForCompare(gitDir.path)
      ? commonDirCanonical
      : undefined;
  const workDir =
    resolved.workDir === undefined
      ? undefined
      : cwdCanonical && isDerivedFromCanonicalCwd(resolved.workDir, cwd)
        ? { path: resolved.workDir, canonical: true }
        : await canonicalize(resolved.workDir);
  const canonical =
    gitDir.canonical && (commonDir?.canonical ?? true) && (workDir?.canonical ?? true);
  const { commonDir: _lexicalCommonDir, ...resolvedSansCommonDir } = resolved;
  return {
    layout: {
      ...resolvedSansCommonDir,
      gitDir: gitDir.path,
      ...(commonDir !== undefined ? { commonDir: commonDir.path } : {}),
      ...(workDir !== undefined ? { workDir: workDir.path } : {}),
    },
    canonical,
  };
};

/**
 * True when `workDir` fell out of discovery against `cwd` — equal to it, or
 * a strict ancestor of it. Combined with the caller's proof that `cwd`'s own
 * realpath SUCCEEDED, this is a zero-syscall proof of canonical form: an
 * ancestor of a realpath is itself real, so re-realpathing such a `workDir`
 * can never change it. Without that proof (a lexical cwd fallback) the
 * ancestor may still traverse a symlink and must be realpathed normally.
 */
const isDerivedFromCanonicalCwd = (workDir: string, cwd: string): boolean =>
  workDir === cwd || cwd.startsWith(`${workDir}${nativePolicy.sep}`);

/**
 * Extends `isDerivedFromCanonicalCwd`'s proof by one segment: an ancestor of
 * a realpath is real, and a non-symlink CHILD of a real directory is real
 * too, so `<real workDir>/.git` is already `gitDir`'s realpath whenever
 * `gitDir` is literally that join AND `isPlainDirectory` (an lstat, not a
 * followed stat) confirms it is a directory and not itself a symlink.
 * `realpath` would return the exact same string here — recomputing it costs a
 * syscall for an answer this proof already has for free. Every operand
 * matters: dropping any one admits a case the proof does not cover (a
 * symlinked `.git`, a `gitDir` the discovery walk did not derive from `cwd`,
 * or a `cwd` whose OWN realpath never actually ran).
 */
const gitDirIsDerivable = (
  cwdCanonical: boolean,
  cwd: string,
  resolved: RepositoryLayoutInput,
  isPlainDirectory: (path: string) => boolean,
): boolean =>
  cwdCanonical &&
  resolved.workDir !== undefined &&
  isDerivedFromCanonicalCwd(resolved.workDir, cwd) &&
  resolved.gitDir === nodePath.join(resolved.workDir, '.git') &&
  isPlainDirectory(resolved.gitDir);

/**
 * `resolved.gitDir`'s canonical form: the zero-syscall proof's answer when
 * `gitDirIsDerivable`, otherwise today's realpath. Extracted out of
 * `resolveNodeLayout` so that function's own branching stays within the
 * linter's complexity budget — this ternary carries none of its own.
 */
const resolveGitDirCanonical = (
  cwdCanonical: boolean,
  cwd: string,
  resolved: RepositoryLayoutInput,
  isPlainDirectory: (path: string) => boolean,
  canonicalize: Canonicalize,
): Promise<{ path: string; canonical: boolean }> =>
  gitDirIsDerivable(cwdCanonical, cwd, resolved, isPlainDirectory)
    ? Promise.resolve({ path: resolved.gitDir, canonical: true })
    : canonicalize(resolved.gitDir);

export type { AdapterSet } from './adapter-detect.js';
export { detectRuntime, isBrowser, isNode } from './adapter-detect.js';
export { TsgitError, type TsgitErrorData } from './domain/error.js';
export { consoleProgress, noopProgress, type ProgressReporter } from './progress.js';
export * from './public-types.js';
export type { OpenRepositoryOptions, Repository } from './repository.js';
