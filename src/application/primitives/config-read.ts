import {
  configBadNumericValue,
  configInvalidEnumValue,
  configMissingValue,
  fsckCannotDemote,
  fsckUnknownMsgId,
} from '../../domain/commands/error.js';
import { type CheckStat, parseCheckStat } from '../../domain/config/check-stat.js';
import type { ConfigToken, IniSection } from '../../domain/config/config-ini.js';
import {
  GIT_C_INT_MAX,
  GIT_C_INT_MIN,
  GIT_UINT64_MAX,
  parseGitBoolean,
  parseGitInt,
  parseIniSectionsFromTokens,
  tokenizeConfig,
} from '../../domain/config/config-ini.js';
import {
  parseRenameDetection,
  type RenameDetection,
} from '../../domain/config/rename-detection.js';
import type { HeadingRule } from '../../domain/diff/hunk-heading.js';
import type { DiffAlgorithm } from '../../domain/diff/line-diff.js';
import { TsgitError } from '../../domain/error.js';
import type { FsckConfiguredSeverity } from '../../domain/fsck/index.js';
import { CONFIGURABLE_MSG_IDS, FATAL_MSG_IDS, parseFsckSeverity } from '../../domain/fsck/index.js';
import { diffAlgorithmValue } from '../../domain/merge/strategy-options.js';
import { parseDisambiguationHint } from '../../domain/objects/disambiguation-hint.js';
import type { FilePath } from '../../domain/objects/object-id.js';
import { asciiLower } from '../../domain/pretty/ascii.js';
import type { ReflogExpiryConfigEntry } from '../../domain/reflog/expire-policy.js';
import { type SequencerCleanup, sequencerCleanupMode } from '../../domain/sequencer/index.js';
import { parseSubmoduleIgnore } from '../../domain/submodule/ignore-mode.js';
import type { Context } from '../../ports/context.js';
import { invalidateScopedConfigCache } from './config-scoped-read.js';
import { readEscapedUtf8 } from './internal/fs-probes.js';
import { layoutFailsTrustGate } from './internal/layout-verdict.js';
import { commonGitDir } from './path-layout.js';

// Re-exported verbatim: these symbols physically live in
// `src/domain/config/config-ini.ts` now (the pure tokenizer/parser layer,
// split out to break an import cycle — see that file's header comment), but
// every external consumer still imports them from here, so every symbol an
// existing caller depends on stays reachable from this module.
// `HeaderPrefixScan`/`SectionHeaderParse` are NOT in this list — no caller
// inside or outside this package imports them by name (`scanHeaderPrefix`'s
// callers consume the returned shape structurally), so they stay internal to
// `config-ini.ts`.
export type { ConfigToken, IniSection } from '../../domain/config/config-ini.js';
export {
  parseIniSections,
  scanHeaderPrefix,
  skipGitSpace,
} from '../../domain/config/config-ini.js';
export { parseGitBoolean, parseGitInt, tokenizeConfig };

/** `push.default` mode; `tracking` is a deprecated alias canonicalized to `upstream` at parse time. */
export type PushDefaultMode = 'nothing' | 'current' | 'upstream' | 'simple' | 'matching';

const CORE_EOL_VALUES = ['lf', 'crlf', 'native'] as const;
type CoreEol = (typeof CORE_EOL_VALUES)[number];

/**
 * Subset of `.git/config` that v1 commands consume. Only fields actually used by
 * commands are typed — the parser ignores everything else (lenient, like git itself).
 */
export interface ParsedConfig {
  readonly core?: {
    readonly bare?: boolean;
    readonly excludesFile?: string;
    readonly attributesFile?: string;
    readonly logAllRefUpdates?: boolean | 'always';
    /** `core.autocrlf` — `input` is the third state beyond git's boolean grammar. */
    readonly autoCrlf?: boolean | 'input';
    /** `core.eol` — absent when unset, valueless, empty or unrecognised. */
    readonly eol?: CoreEol;
    /** `core.safecrlf` — `warn` is the third state beyond git's boolean grammar. */
    readonly safeCrlf?: boolean | 'warn';
    readonly hooksPath?: string;
    /** `core.notesRef` — default notes ref when neither explicit arg nor `GIT_NOTES_REF` is set. */
    readonly notesRef?: string;
    readonly sparseCheckout?: boolean;
    readonly sparseCheckoutCone?: boolean;
    /** `core.ignoreCase` — path comparisons fold ASCII case (git's `ignore_case`). */
    readonly ignoreCase?: boolean;
    /** `core.fileMode` — whether the executable bit of a work file is trusted (git's `trust_executable_bit`). */
    readonly fileMode?: boolean;
    /** `core.quotePath` — whether a byte from 0x80 in a path is escaped (git's `quote_path_fully`); git defaults to true. */
    readonly quotePath?: boolean;
    /** `core.trustCtime` — whether an index entry's ctime counts as stat drift (git's `trust_ctime`); git defaults to true. */
    readonly trustCtime?: boolean;
    /** `core.checkStat` — `minimal` leaves ctime, uid, gid and inode out of the stat comparison (git's `check_stat`). */
    readonly checkStat?: CheckStat;
    /** `core.symlinks` — whether symlinks are checked out as links (git's `has_symlinks`); git defaults to true. */
    readonly symlinks?: boolean;
    readonly looseCompression?: number;
    /** `core.maxTreeDepth` — max tree-recursion depth; git defaults to 2048 when unset. */
    readonly maxTreeDepth?: number;
    /** `core.commentChar` or `core.commentString`, the last entry of the two; absent for `auto`, an empty value or none. */
    readonly commentString?: string;
    /** `core.sshCommand` — shell string resolved by `resolveSshCommand` ahead of `GIT_SSH`. */
    readonly sshCommand?: string;
    /**
     * `core.deltaBaseCacheLimit` — unsigned-long bytes; absent when unset or
     * malformed (lenient read). A value above `Number.MAX_SAFE_INTEGER`
     * becomes an inexact `number`; it is only ever used as a comparison bound
     * for `LruCache`, never arithmetic, so the inexactness is harmless.
     */
    readonly deltaBaseCacheLimit?: number;
    /**
     * `core.packedGitWindowSize` — bytes; an upper bound on the pack window
     * cache's per-window size. Absent when unset or malformed (lenient read).
     */
    readonly packedGitWindowSize?: number;
    /**
     * `core.packedGitLimit` — bytes; an upper bound on the pack window
     * cache's registry-wide byte budget. Absent when unset or malformed
     * (lenient read).
     */
    readonly packedGitLimit?: number;
    /**
     * `core.bigFileThreshold` — bytes; a blob whose declared size exceeds
     * this takes git's streamed verification instead of a buffered one
     * (`read_loose_object`'s `check_stream_oid` arm). Absent when unset or
     * malformed (lenient read); git's own default (512 MiB) is applied by
     * the caller, not here.
     */
    readonly bigFileThreshold?: number;
    /**
     * `core.abbrev` — `auto`, `full` (a false-boolean text: git abbreviates to
     * the whole hex length), or an explicit length of at least 4 that the
     * caller clamps to its hash width. Absent when unset or unusable
     * (lenient read); `assertValidAbbrevConfig` refuses an unusable value.
     */
    readonly abbrev?: 'auto' | 'full' | number;
    /** `core.untrackedCache` — absent for `keep`, a non-boolean or a valueless key (git's default). */
    readonly untrackedCache?: boolean;
  };
  readonly user?: { readonly name?: string; readonly email?: string; readonly signingKey?: string };
  readonly remote?: ReadonlyMap<
    string,
    {
      readonly url?: string;
      /** `remote.<name>.pushurl` — push-only URL; `push` reads `pushUrl ?? url`. */
      readonly pushUrl?: string;
      readonly fetch?: ReadonlyArray<string>;
      /** `remote.<name>.push` — the remote's own push refspecs, in config order. */
      readonly push?: ReadonlyArray<string>;
      /** `remote.<name>.promisor` — true when this is a partial-clone promisor remote. */
      readonly promisor?: boolean;
      /** `remote.<name>.partialclonefilter` — the canonical filter spec applied at clone. */
      readonly partialCloneFilter?: string;
    }
  >;
  /** `remote.pushDefault` — subsectionless `[remote]` only; per-remote `[remote "x"] pushDefault` is not read. */
  readonly remotePushDefault?: string;
  readonly branch?: ReadonlyMap<
    string,
    {
      readonly remote?: string;
      /** The first `branch.<name>.merge` value — the upstream git's `branch_get_upstream` reads. */
      readonly merge?: string;
      /** Every `branch.<name>.merge` value, in config order — git merges them all. */
      readonly merges?: ReadonlyArray<string>;
      /** `branch.<name>.pushRemote` — overrides the push-remote for this branch. */
      readonly pushRemote?: string;
    }
  >;
  /** `[submodule "<name>"]` — the registered (initialised) submodules. */
  readonly submodule?: ReadonlyMap<
    string,
    { readonly url?: string; readonly active?: boolean; readonly update?: string }
  >;
  /** `[merge "<driver>"]` — configured custom merge drivers. */
  readonly merge?: ReadonlyMap<
    string,
    { readonly name?: string; readonly driver?: string; readonly recursive?: string }
  >;
  /** `[diff "<name>"]` configured diff/textconv drivers. `binary` is the
   *  driver's own tristate binary-vs-text override, read by similarity/break
   *  scoring for a `diff=<name>` attribute (`resolveSimilarityOverride`).
   *  `heading` holds the later of `funcname` and `xfuncname`. */
  readonly diff?: ReadonlyMap<
    string,
    {
      readonly textconv?: string;
      readonly cachetextconv?: boolean;
      readonly binary?: boolean;
      readonly heading?: HeadingRule;
      readonly algorithm?: DiffAlgorithm;
    }
  >;
  /** `[filter "<name>"]` configured clean/smudge filter drivers. */
  readonly filter?: ReadonlyMap<
    string,
    {
      readonly clean?: string;
      readonly smudge?: string;
      readonly process?: string;
      readonly required?: boolean;
    }
  >;
  /** `[extensions]` — `partialClone` names the promisor remote of a partial clone. */
  readonly extensions?: { readonly partialClone?: string };
  /** `commit.gpgSign` — sign commits by default when true. */
  readonly commit?: {
    readonly gpgSign?: boolean;
    /** `commit.cleanup`: the last entry that names a mode; git warns about any other word and skips it. */
    readonly cleanup?: SequencerCleanup;
  };
  /** `tag.gpgSign` — sign annotated tags by default when true. */
  readonly tag?: { readonly gpgSign?: boolean };
  /**
   * `[pack]` — pack-writing behaviour. `writeReverseIndex` writes a sibling
   * `.rev` beside each pack index (git default `true`). `window` bounds how
   * many recent objects the delta selector considers as bases (git default
   * `10`). `depth` bounds the longest delta chain the writer builds (git
   * default `50`). `windowMemory` bounds the window's total resident size in
   * bytes; unset or `0` means unlimited (git default). `useSparse` marks a
   * `pack-objects --revs` excluded side only along the paths both sides hold
   * (git default `true`).
   */
  readonly pack?: {
    readonly writeReverseIndex?: boolean;
    readonly useSparse?: boolean;
    readonly window?: number;
    readonly depth?: number;
    readonly windowMemory?: number;
  };
  /**
   * `[gc]` — maintenance's `gc` task settings. `auto` (git default `6700`) is
   * consulted only under `auto: true`; `pruneExpire` (git default
   * `2.weeks.ago`) is the raw config string, resolved by `configExpiryCutoff`;
   * `cruftPacks` (git default `true`) routes surviving unreachable objects
   * to a cruft pack rather than loose files.
   */
  readonly gc?: {
    readonly auto?: number;
    readonly pruneExpire?: string;
    /** `gc.worktreePruneExpire` (git default `3.months.ago`) — raw, resolved by `configExpiryCutoff`. */
    readonly worktreePruneExpire?: string;
    readonly cruftPacks?: boolean;
  };
  readonly push?: {
    /** `push.gpgSign` — sign push certificates: `true`/`false`, or `if-asked` (server-requested). */
    readonly gpgSign?: 'true' | 'false' | 'if-asked';
    /** `push.default` — canonicalized push remote-selection mode (`tracking` maps to `upstream`). */
    readonly default?: PushDefaultMode;
  };
  /** `[mailmap]` — extra mailmap sources layered on the worktree `.mailmap`. */
  readonly mailmap?: {
    /** `mailmap.file` — path of a mailmap file. */
    readonly file?: string;
    /** `mailmap.blob` — revision expression naming a mailmap blob. */
    readonly blob?: string;
  };
  /** `[trailer]` — trailer parsing: the separator characters and per-token canonical keys. */
  readonly trailer?: {
    /** `trailer.separators` — characters accepted as the key/value separator. */
    readonly separators?: string;
    /**
     * Tokens named by `trailer.<token>.{key,command,cmd,where,ifexists,ifmissing}`, in file order
     * (subsection name, first spelling), each with its `trailer.<token>.key` when it has one.
     */
    readonly keys?: ReadonlyMap<string, string | undefined>;
  };
  /** `[gpg]` — signing backend selection and the external program(s) invoked to sign/verify. */
  readonly gpg?: {
    readonly format?: 'openpgp' | 'ssh' | 'x509';
    readonly program?: string;
    /** `gpg.ssh.program` — the `ssh-keygen`-compatible binary used for `gpg.format = ssh`. */
    readonly ssh?: {
      readonly program?: string;
      /** `gpg.ssh.allowedSignersFile` — signers file consulted when verifying SSH signatures. */
      readonly allowedSignersFile?: string;
      /** `gpg.ssh.revocationFile` — revoked-keys file consulted when verifying SSH signatures. */
      readonly revocationFile?: string;
    };
  };
}

/**
 * One read of `readConfig`, cached per session: the LOCAL `${commonGitDir}/config`
 * parse (`parsed`), its token stream (`tokens`), and the absolute path those
 * tokens were read from (`source`) — every field describes the SAME single
 * file. NOT a multi-scope merge: see `loadConfigEntry`'s own docstring for
 * why local-only is deliberate.
 *
 * The seven `findFirstInvalid*`/`findLastInvalid*` finders further down walk
 * `tokens` to locate a malformed entry and report `source` as its file — the
 * eager config gate (`assertEagerConfigValid`/`assertDiscoveryBooleansValid`)
 * refuses on a malformed LOCAL config only, exactly as it always has. A
 * missing file is normal (empty), not an error.
 */
interface ConfigCacheEntry {
  readonly parsed: ParsedConfig;
  readonly tokens: ReadonlyArray<ConfigToken>;
  readonly source: string;
}

interface CachedConfigEntry {
  readonly promise: Promise<ConfigCacheEntry>;
  readonly mtimeKey: string;
  /**
   * Set by `openConfigEpoch` (the operational gate's one-stat-per-command
   * freshness boundary) — never by `readConfigEntry`'s own per-read path.
   * While `true`, every `readConfigEntry` call this command makes serves
   * this entry with ZERO further `stat`; a primitive-only session, which
   * never opens an epoch, never sees this flip and keeps paying its own
   * per-read stat (see `readConfigEntry`).
   */
  trusted: boolean;
}

/** Sentinel `mtimeKey` for "the config file does not exist" — distinct from
 *  any real `mtimeMs:size` pair, so a file that is CREATED between two calls
 *  is never mistaken for the absent state it replaces. */
// Stryker disable next-line StringLiteral: equivalent — a real mtimeKey is always `${mtimeMs}:${size}` (digits and a colon); '' can never collide with that shape any less than 'absent' does, so the literal sentinel text carries no observable behavior.
const CONFIG_ABSENT_MTIME_KEY = 'absent';

/**
 * `${mtimeMs}:${size}` for `path`, or {@link CONFIG_ABSENT_MTIME_KEY} when it
 * does not exist — mirrors `ref-store.ts`'s `loadPackedRefs` and
 * `load-reftable-stack.ts`'s own mtime-keyed invalidation. Keying the cache
 * on session alone (below) shares it across every Context derived from the
 * same repository-open, INCLUDING a plain `{ ...ctx, x }` spread that never
 * goes through `deriveContext` — so a raw `ctx.fs.writeUtf8` past the config
 * writers' `invalidateConfigCache` call (the pattern most tests use to seed
 * config) must still be observed on the next read. A stat-based check is
 * what makes that safe without giving up the cross-derivation sharing this
 * cache exists for.
 */
async function configMtimeKey(ctx: Context, path: string): Promise<string> {
  try {
    const stat = await ctx.fs.stat(path);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch (err) {
    if (err instanceof TsgitError && err.data.code === 'FILE_NOT_FOUND') {
      return CONFIG_ABSENT_MTIME_KEY;
    }
    throw err;
  }
}

/**
 * At most one IN-FLIGHT `configMtimeKey` stat per session: every
 * `readConfigEntry` call that starts before the previous one's stat has
 * settled joins that SAME pending answer, so the up to eight concurrent
 * finders `assertEagerConfigValid`/`assertDiscoveryBooleansValid` fan out
 * via one `Promise.all` share one stat between them rather than paying one
 * each — the measured 8-way-concurrent-stat cost this coalescing closes.
 *
 * Cleared the INSTANT the stat settles, never held past it: a later,
 * genuinely separate `readConfigEntry` call (a different command, or the
 * same session's next gate stage, both of which run after the previous
 * stat's promise has already resolved) still pays its own fresh stat. That
 * is what keeps the "external `ctx.fs.writeUtf8` past `invalidateConfigCache`
 * is observed on the next read" contract intact — this coalesces duplicate
 * concurrent work, it does not skip staleness detection.
 */
let inflightMtimeKey: WeakMap<Context['session'], Promise<string>> = new WeakMap();

function coalescedMtimeKey(ctx: Context, path: string): Promise<string> {
  const existing = inflightMtimeKey.get(ctx.session);
  if (existing !== undefined) return existing;
  const pending = configMtimeKey(ctx, path);
  inflightMtimeKey.set(ctx.session, pending);
  // `.finally()` returns its OWN promise, which rejects independently of
  // `pending` when `pending` rejects — the caller below observes and
  // handles `pending`'s own rejection via the returned value, but this
  // derived one is otherwise never awaited or caught, so it would surface
  // as a SECOND, unhandled rejection for the exact same fault. The no-op
  // `.catch()` marks only this derived promise as handled; it changes
  // nothing about what the caller sees.
  pending
    .finally(() => {
      if (inflightMtimeKey.get(ctx.session) === pending) inflightMtimeKey.delete(ctx.session);
    })
    .catch(() => {});
  return pending;
}

// Keyed on `ctx.session` — not `ctx` itself — so every Context derived from
// the same repository-open shares one parse instead of missing on every
// spread-derivation. Cache reference is mutable so test code can swap in a
// fresh WeakMap and guarantee isolation between cases that re-use the same
// session (the WeakMap itself can't be iterated, so a true reset requires
// replacement).
let cache: WeakMap<Context['session'], CachedConfigEntry> = new WeakMap();

/**
 * The operational gate-verdict memo `internal/repo-state.ts` populates via
 * `memoizeGateVerdict`, below — owned HERE rather than there so
 * `invalidateConfigCache` can drop it without `repo-state.ts` importing this
 * module's own invalidator: `repo-state.ts` already imports the finders
 * above, and the reverse import would cycle. The verdict shape (`FilePath`)
 * is the only thing this module knows about it; `compute` — supplied by the
 * caller — is what actually builds one.
 *
 * Keyed on `ctx.session` — not `ctx` itself — for the same reason as `cache`
 * above, and for a correctness reason specific to this memo: the verdict is
 * DERIVED FROM the parse `cache`'s content (`computeGateVerdict` calls
 * `assertEagerConfigValid`, which reads the cached tokens), so the two must
 * share exactly one invalidation domain. Keying this memo on `ctx` while
 * `cache` keys on `ctx.session` would let a config write observed through a
 * DERIVED Context (same session, different object) refresh the shared parse
 * cache while leaving the ORIGINAL Context's verdict entry stale — a
 * mid-session config edit that should flip the gate to refuse would instead
 * keep passing through the original Context, since `invalidateConfigCache`
 * only ever drops the caller's own key.
 */
interface VerdictEntry<T> {
  readonly promise: Promise<T>;
  /**
   * Mutable in exactly one direction: seeded with the caller's snapshot at
   * CALL time, and — only when that snapshot is the absent sentinel —
   * reconciled to the post-resolution snapshot the instant `promise`
   * RESOLVES (see `memoizeSessionVerdict`). A session's first-ever touch
   * calls in before anything has read the file, so the call-time snapshot is
   * that sentinel; reconciling it is what lets
   * `repoSettingsVerdictSettled` recognise a verdict as current for the key
   * it actually validated, rather than the placeholder key that predated it.
   * A key that was already real stays put — see the reconciliation's own
   * comment for why advancing it would be unsound.
   */
  mtimeKey: string;
  /** Flipped by `memoizeSessionVerdict` the instant `promise` RESOLVES — never on a rejection. */
  settled: boolean;
}

let gateVerdictCache: WeakMap<Context['session'], VerdictEntry<FilePath>> = new WeakMap();

/**
 * The repo-settings class's own verdict memo (`internal/repo-settings-gate.ts`'s
 * `assertRepoSettingsValid`) — same shape and same reason for living here as
 * `gateVerdictCache` above (a shared invalidation domain with the parse
 * `cache`, and `repo-settings-gate.ts` importing this module rather than the
 * reverse to avoid a cycle), a separate slot because the two verdicts are
 * independent classes with independent computations.
 */
let repoSettingsVerdictCache: WeakMap<Context['session'], VerdictEntry<void>> = new WeakMap();

/**
 * The mtimeKey a verdict memo re-keys against: whatever the parse `cache`
 * currently associates with this session — TRUSTED or not — read with ZERO
 * I/O (a plain property lookup, never a `stat`). A session that has never
 * read config at all falls back to the same absent sentinel `configMtimeKey`
 * uses, so two SYNCHRONOUS, back-to-back calls in the same tick (before
 * either's `compute` has had a chance to populate the parse cache) still
 * observe an IDENTICAL key and correctly share one in-flight `compute` —
 * single-flight survives the mtimeKey becoming part of the cache key.
 *
 * Inside an open epoch this is the epoch's own fresh key, so a verdict memo
 * re-derives the instant `openConfigEpoch` notices a changed file — closing
 * the gap `internal/repo-settings-gate.ts`'s docstring describes. Outside an
 * epoch (primitive-only), it is whatever the LAST per-read stat produced,
 * which is enough to notice a rewrite once something has actually re-read
 * the file — the freshness `readConfigEntry` itself already guarantees.
 */
const snapshotConfigMtimeKey = (ctx: Context): string =>
  cache.get(ctx.session)?.mtimeKey ?? CONFIG_ABSENT_MTIME_KEY;

/**
 * Reconciles the placeholder {@link CONFIG_ABSENT_MTIME_KEY} `entry.mtimeKey`
 * was seeded with, ONLY when it is still that sentinel — a session's
 * first-ever touch, where nothing had read the file at call time, so the key
 * captured then is a placeholder rather than a validated one. Without this
 * the placeholder would stay pinned forever and the key-aware
 * `repoSettingsVerdictSettled` fast path would never recognise this entry as
 * current for the key it just validated.
 *
 * A REAL key is never overwritten: the snapshot read here is whatever the
 * parse cache holds at `.then` time, which a concurrent read that re-keyed
 * the cache mid-`compute` may already have moved on to. Stamping that on
 * would advertise the verdict as current for a key it never validated, and
 * the boundaries branching on `settled` would then skip the refusal
 * `assertRepoSettingsValid` owes the new bytes.
 */
const reconcileAbsentKey = <T>(entry: VerdictEntry<T>, ctx: Context): void => {
  if (entry.mtimeKey === CONFIG_ABSENT_MTIME_KEY) {
    entry.mtimeKey = snapshotConfigMtimeKey(ctx);
  }
};

/**
 * Get-or-populate a per-session verdict memo in `slot`, re-keyed on
 * `mtimeKey`: a second call sharing the same, unchanged session AND the same
 * `mtimeKey` joins the promise the first call started rather than re-running
 * `compute`; a call whose `mtimeKey` differs from what is cached is treated
 * as a miss and recomputes — this is what lets an external edit invalidate a
 * verdict memo without either binding needing to call `invalidateConfigCache`
 * itself. The caller's invalidator still drops the relevant slot outright,
 * so a config write observed through it — from ANY Context sharing the
 * session, not just the one that first populated the memo — is observed
 * here too.
 *
 * A REJECTED verdict is never left cached: `compute` can fail on a transient
 * condition (EACCES/EIO/EMFILE reading the config file) that has nothing to
 * do with the repository's actual state, and caching that failure would
 * permanently poison the session until the caller's invalidator happens to
 * run — every later command would refuse for a fault that already cleared.
 * The eviction only removes the entry when it is STILL the one this call
 * populated: a later, successful `compute` may already have replaced it
 * (e.g., a concurrent call after invalidation), and this handler must not
 * evict that fresh entry out from under it.
 *
 * `settled` lives on the ENTRY, not on a session-keyed side set: replacing
 * the entry (a changed `mtimeKey`, reached via THIS function) starts a
 * fresh, unsettled one by construction. That alone does not protect the
 * synchronous `repoSettingsVerdictSettled` fast path, which reads whatever
 * entry currently sits in the slot without ever calling back in here — it
 * needs its own `mtimeKey` comparison against `snapshotConfigMtimeKey`, and
 * that comparison is the SOLE mechanism keeping a verdict a newer key has
 * superseded from being reported `true`.
 */
const memoizeSessionVerdict = <T>(
  slot: WeakMap<Context['session'], VerdictEntry<T>>,
  ctx: Context,
  mtimeKey: string,
  compute: (ctx: Context) => Promise<T>,
): Promise<T> => {
  const existing = slot.get(ctx.session);
  if (existing !== undefined && existing.mtimeKey === mtimeKey) return existing.promise;
  const pending = compute(ctx);
  const entry: VerdictEntry<T> = { promise: pending, mtimeKey, settled: false };
  slot.set(ctx.session, entry);
  pending
    .then(() => {
      entry.settled = true;
      reconcileAbsentKey(entry, ctx);
    })
    .catch(() => {
      if (slot.get(ctx.session) === entry) slot.delete(ctx.session);
    });
  return pending;
};

export const memoizeGateVerdict = (
  ctx: Context,
  compute: (ctx: Context) => Promise<FilePath>,
): Promise<FilePath> =>
  memoizeSessionVerdict(gateVerdictCache, ctx, snapshotConfigMtimeKey(ctx), compute);

/**
 * `internal/repo-settings-gate.ts`'s own binding of {@link memoizeSessionVerdict}.
 */
export const memoizeRepoSettingsVerdict = (
  ctx: Context,
  compute: (ctx: Context) => Promise<void>,
): Promise<void> =>
  memoizeSessionVerdict(repoSettingsVerdictCache, ctx, snapshotConfigMtimeKey(ctx), compute);

/**
 * The synchronous hot-path fast path: true once `assertRepoSettingsValid` has
 * RESOLVED for this session's CURRENT key — never merely been called, and
 * never for a verdict a changed config key has since superseded.
 * `getPackRegistry` and `commitHeader` branch on this to skip the `await` on
 * a warm session; a `false` here means the caller must await
 * `assertRepoSettingsValid` itself (first touch this session, the first
 * touch after an invalidation, or the first touch after the epoch re-keyed).
 *
 * The `mtimeKey` comparison is the ONLY thing standing between a superseded
 * verdict and this fast path — nothing drops the memo on a re-key. A
 * primitive-only caller that rewrites `.git/config` outside any gate re-keys
 * the parse cache on its next `readConfigEntry`, and this comparison is what
 * turns that into a miss here instead of a stale `settled === true`.
 * `snapshotConfigMtimeKey` is zero I/O — a plain WeakMap read — so it closes
 * the gap without adding a `stat` to the hot path.
 */
export const repoSettingsVerdictSettled = (ctx: Context): boolean => {
  const entry = repoSettingsVerdictCache.get(ctx.session);
  return entry?.settled === true && entry.mtimeKey === snapshotConfigMtimeKey(ctx);
};

/**
 * Read and cache the LOCAL config (see `loadConfigEntry`'s own docstring for
 * why merging system/global/worktree scopes here was tried and reverted —
 * this reads `${commonGitDir}/config` alone).
 *
 * The cache is keyed on `ctx.session`, with mtime+size staleness detection
 * on top (see `configMtimeKey`/`coalescedMtimeKey`) — a fresh session gets a
 * fresh read; a write observed through any Context sharing the session
 * invalidates it for every other. Concurrent calls share the same in-flight
 * promise (single-flight per session).
 */
export const readConfig = (ctx: Context): Promise<ParsedConfig> =>
  readConfigEntry(ctx).then((entry) => entry.parsed);

/**
 * The cache accessor: returns the per-session `ConfigCacheEntry` promise,
 * single-flight (concurrent calls share the same in-flight read). Both
 * `readConfig` (`.parsed`) and the valueless finders (`.tokens`) consume it,
 * so the file is read and tokenized at most once per session until the
 * config file's own mtime+size change or `invalidateConfigCache` runs.
 *
 * The mtime check and the cache lookup/populate are a single `await`-free
 * span: two concurrent calls that both miss the CONTENT cache each ask
 * `coalescedMtimeKey` for a key, but share its single in-flight stat rather
 * than each paying their own — whichever resumes first then populates the
 * content cache atomically before the other can observe it, so only one
 * ever starts `loadConfigEntry` — the single-flight guarantee holds despite
 * the stat.
 */
const readConfigEntry = async (ctx: Context): Promise<ConfigCacheEntry> => {
  // The trust gate refuses before any I/O — not even a stat — so an
  // untrusted layout is recomputed fresh every call (cheap: no fs access)
  // rather than consulting or populating the cache below.
  if (layoutFailsTrustGate(ctx.layout)) return loadConfigEntry(ctx);
  // Inside an epoch `openConfigEpoch` already opened (this command's own
  // gate, or an earlier one against the same session): the entry is fresh
  // by construction, so every further call this command makes is a plain
  // WeakMap hit — ZERO further `stat`.
  const trusted = cache.get(ctx.session);
  if (trusted?.trusted === true) return trusted.promise;
  // No open epoch (a primitive-only session, or one whose epoch has not run
  // yet) — today's per-read freshness check: pay a stat, and reuse the
  // cached parse only when that stat's key still matches it.
  const path = `${commonGitDir(ctx)}/config`;
  const mtimeKey = await coalescedMtimeKey(ctx, path);
  const cached = cache.get(ctx.session);
  if (cached !== undefined && cached.mtimeKey === mtimeKey) {
    return cached.promise;
  }
  const promise = loadConfigEntry(ctx);
  cache.set(ctx.session, { promise, mtimeKey, trusted: false });
  return promise;
};

/**
 * The operational gate's freshness boundary: exactly ONE `stat` of
 * `.git/config`, run once per `assertOperationalRepository` call. An
 * unchanged key marks the existing parse entry `trusted` for the rest of
 * this command, so every `readConfigEntry` call it makes — including the
 * gate's OWN eager finders, called right after this returns — shares that
 * one parse with zero further `stat`. A changed key (or a session that has
 * never read config at all) seeds a FRESH, already-trusted entry instead:
 * calling `loadConfigEntry` here, rather than merely dropping the stale one,
 * is what lets a cold-cache command still end this call with a populated,
 * trusted entry — the same total cost (one stat, one read) TODAY's
 * gate-triggered `assertEagerConfigValid` fan-out already pays, just moved
 * earlier.
 *
 * Neither verdict memo is touched here, and neither needs to be. Re-keying
 * the parse entry is ITSELF what supersedes them: `snapshotConfigMtimeKey`
 * reads the key this function just installed, so
 * `repoSettingsVerdictSettled`'s synchronous fast path compares a verdict's
 * own key against the new one and reports a miss, and `memoizeSessionVerdict`
 * treats the same mismatch as a miss and recomputes. Deleting the entries in
 * addition — which this function used to do — could change no observable
 * outcome, because the `cache.set` below always lands on the same tick.
 *
 * An untrusted/implicit-bare layout is skipped entirely: `readConfigEntry`
 * never populates the cache for one either, so there is nothing to trust and
 * nothing to stat — the ownership-trust gate (`assertTrusted`, downstream)
 * still refuses on its own.
 */
export const openConfigEpoch = async (ctx: Context): Promise<void> => {
  if (layoutFailsTrustGate(ctx.layout)) return;
  const path = `${commonGitDir(ctx)}/config`;
  const mtimeKey = await coalescedMtimeKey(ctx, path);
  const existing = cache.get(ctx.session);
  if (existing !== undefined && existing.mtimeKey === mtimeKey) {
    existing.trusted = true;
    return;
  }
  cache.set(ctx.session, { promise: loadConfigEntry(ctx), mtimeKey, trusted: true });
};

/**
 * @internal — test-only cache reset between cases. Replaces every WeakMap
 * this module owns (the parse cache — trusted bit included, the two verdict
 * memos, and the in-flight stat-coalescing memo), mirroring what
 * `invalidateConfigCache` drops in production plus the transient memo that
 * never survives past its own settling anyway.
 */
export const __resetConfigCacheForTests = (): void => {
  cache = new WeakMap();
  gateVerdictCache = new WeakMap();
  repoSettingsVerdictCache = new WeakMap();
  inflightMtimeKey = new WeakMap();
};

/**
 * Drop the cached `readConfig` entry for the session, AND both verdict
 * memos — the operational gate's (`memoizeGateVerdict`) and the repo-settings
 * class's (`memoizeRepoSettingsVerdict`), owned here for the same reason (see
 * `memoizeGateVerdict`'s docstring) — all session-keyed, so a call through
 * ANY Context sharing `ctx.session` drops the entry every OTHER Context in
 * that session would otherwise keep serving stale. One invalidation domain
 * for every cache `readConfigEntry` feeds.
 *
 * DELEGATES to `invalidateScopedConfigCache` (`config-scoped-read.ts`) so a
 * caller who invalidates only this cache — an embedder unaware of the
 * scoped-sections cache, or test code that seeds config with a raw
 * `ctx.fs.writeUtf8` and calls only this invalidator — still observes a
 * fresh scoped read next time, rather than a same-tick-frozen stat
 * indefinitely masking the rewrite there too. Every config writer ALSO calls
 * `invalidateScopedConfigCache` directly (see `update-config.ts` and
 * `update-config-sections.ts`); that explicit call still matters — it is
 * what lets a caller invalidate the scoped cache WITHOUT touching this one
 * (not needed today, but the pairing is not required to only run one way).
 */
export const invalidateConfigCache = (ctx: Context): void => {
  cache.delete(ctx.session);
  gateVerdictCache.delete(ctx.session);
  repoSettingsVerdictCache.delete(ctx.session);
  invalidateScopedConfigCache(ctx);
};

/**
 * Build the cache entry from the LOCAL config file alone — both the tokens the
 * eager-gate finders walk and the `parsed` projection every typed reader
 * consumes.
 *
 * Local-only is deliberate, not an oversight. Resolving all four scopes the
 * way git does was implemented and reverted: the filesystem port confines a
 * repository to `[workDir, gitDir, commonDir]`, so `~/.gitconfig` and
 * `/etc/gitconfig` sit outside containment and every non-local scope comes
 * back empty regardless. Merging them would be machinery that cannot observe
 * anything. A value set only in global scope is therefore honoured by git and
 * ignored here — a divergence the published docs state outright. Closing it
 * means widening the containment root set, which is a security decision, not
 * a config one. The scope-aware porcelain reader (`readConfigSections`) is
 * unaffected and still serves the `config` command.
 *
 * A layout the ownership-trust gate refuses (`layoutFailsTrustGate` —
 * `untrusted` or `implicitBare`) short-circuits BEFORE the read: the file is
 * never opened, so every consumer of this cache entry — `readConfig`'s
 * `parsed` projection AND the eager-gate token finders below — observes the
 * same empty scope `assertTrusted` is about to refuse on, rather than racing
 * a malformed value in the attacker's file ahead of that refusal.
 */
const loadConfigEntry = async (ctx: Context): Promise<ConfigCacheEntry> => {
  const path = `${commonGitDir(ctx)}/config`;
  if (layoutFailsTrustGate(ctx.layout)) return { parsed: {}, tokens: [], source: path };
  const raw = await readRawConfig(ctx, path);
  if (raw === undefined) return { parsed: {}, tokens: [], source: path };
  const tokens = tokenizeConfig(raw, path);
  return { parsed: assembleParsed(parseIniSectionsFromTokens(tokens)), tokens, source: path };
};

const readRawConfig = async (ctx: Context, path: string): Promise<string | undefined> => {
  try {
    return await readEscapedUtf8(ctx.fs, path);
  } catch (err) {
    if (err instanceof TsgitError && err.data.code === 'FILE_NOT_FOUND') return undefined;
    throw err;
  }
};

export interface ValuelessEntry {
  readonly key: string;
  readonly source: string;
  readonly line: number;
}

const matchesSection = (
  tokenSection: string,
  tokenSubsection: string | undefined,
  section: string,
  subsection: string | undefined,
): boolean =>
  tokenSection.toLowerCase() === section.toLowerCase() && tokenSubsection === subsection;

type ConfigEntryToken = Extract<ConfigToken, { kind: 'entry' }>;
type ConfigHeaderToken = Extract<ConfigToken, { kind: 'header' }>;

/** One entry token with the subsection of the header it sits under. */
interface SectionEntry {
  readonly token: ConfigEntryToken;
  readonly subsection: string | undefined;
}

/** Enters exactly `[<section> "<subsection>"]` (`undefined` ⇒ no subsection). */
const exactSection =
  (section: string, subsection?: string) =>
  (header: ConfigHeaderToken): boolean =>
    matchesSection(header.section, header.subsection, section, subsection);

/** Enters `[<section>]` and every `[<section> "<any>"]` (case-insensitive section). */
const anySubsectionOf = (section: string) => {
  const loweredSection = section.toLowerCase();
  return (header: ConfigHeaderToken): boolean => header.section.toLowerCase() === loweredSection;
};

/**
 * Every entry token, in file order, under a header `enters` accepts. A plain
 * loop collecting into an array: a generator's per-token resume cost shows on
 * every config scan of a large config.
 */
function sectionEntries(
  tokens: ReadonlyArray<ConfigToken>,
  enters: (header: ConfigHeaderToken) => boolean,
): ReadonlyArray<SectionEntry> {
  const entries: SectionEntry[] = [];
  let inSection = false;
  let subsection: string | undefined;
  for (const token of tokens) {
    if (token.kind === 'header') {
      inSection = enters(token);
      subsection = token.subsection;
      continue;
    }
    if (inSection && token.kind === 'entry') entries.push({ token, subsection });
  }
  return entries;
}

/**
 * Valueless-entry detection: scan the repo-local config and return the FIRST
 * valueless (`value === null`) entry, by config-file line, whose key
 * (case-insensitive) is one of `keys` and which sits under `[<section> "<subsection>"]`
 * (subsection `undefined` ⇒ the section with no subsection). Returns the fully-qualified
 * key, the absolute config path, and the 1-based line, or `undefined` when no such
 * entry exists. Walks the cached token stream, so an eager caller (the `[user]`
 * identity pre-flight) pays only an in-memory scan, not a second read.
 */
export const findFirstValuelessEntry = async (
  ctx: Context,
  section: string,
  subsection: string | undefined,
  keys: ReadonlyArray<string>,
): Promise<ValuelessEntry | undefined> => {
  const { tokens, source } = await readConfigEntry(ctx);
  return firstValuelessInTokens(tokens, source, section, subsection, keys);
};

/**
 * `findFirstValuelessEntry` over an arbitrary config file — a non-local scope
 * the cached local read does not cover. The caller names a file it already read.
 */
export const findFirstValuelessEntryAt = async (
  ctx: Context,
  path: string,
  section: string,
  subsection: string | undefined,
  keys: ReadonlyArray<string>,
): Promise<ValuelessEntry | undefined> => {
  const raw = await readEscapedUtf8(ctx.fs, path);
  return firstValuelessInTokens(tokenizeConfig(raw, path), path, section, subsection, keys);
};

const firstValuelessInTokens = (
  tokens: ReadonlyArray<ConfigToken>,
  path: string,
  section: string,
  subsection: string | undefined,
  keys: ReadonlyArray<string>,
): ValuelessEntry | undefined => {
  const keySet = new Set(keys.map((k) => k.toLowerCase()));
  for (const { token } of sectionEntries(tokens, exactSection(section, subsection))) {
    if (token.value !== null) continue;
    const loweredKey = token.key.toLowerCase();
    if (!keySet.has(loweredKey)) continue;
    const loweredSection = section.toLowerCase();
    const qualifiedKey =
      subsection === undefined
        ? `${loweredSection}.${loweredKey}`
        : `${loweredSection}.${subsection}.${loweredKey}`;
    return { key: qualifiedKey, source: path, line: token.startLine + 1 };
  }
  return undefined;
};

/**
 * Subsection-wildcard sibling of `findFirstValuelessEntry`: scan EVERY subsection
 * of `section` (case-insensitive section match, any `subsection`) and return the
 * FIRST valueless (`value === null`) entry, by config-file line, whose key
 * (case-insensitive) is one of `keys`. The qualified key keeps the matched
 * header's subsection verbatim (`${section}.${subsection}.${key}`, section + key
 * lower-cased), or `${section}.${key}` for the subsectionless form. Consumes the
 * cached token stream — one walk, no extra read. Used by the content-merge
 * chokepoint to reproduce git's whole-`[merge *]`-table valueless death.
 *
 * `requireSubsection` skips subsectionless entries (`[merge] key` with no
 * `[merge "<name>"]` header): git's merge-driver keys are only meaningful under a
 * subsection, so a subsectionless valueless `merge.<key>` is inert to git — not a
 * death — and must not be reported.
 */
export const findFirstValuelessInSection = async (
  ctx: Context,
  section: string,
  keys: ReadonlyArray<string>,
  { requireSubsection = false }: { readonly requireSubsection?: boolean } = {},
): Promise<ValuelessEntry | undefined> => {
  const { tokens, source: path } = await readConfigEntry(ctx);
  const keySet = new Set(keys.map((k) => k.toLowerCase()));
  const loweredSection = section.toLowerCase();
  for (const { token, subsection } of sectionEntries(tokens, anySubsectionOf(section))) {
    if (token.value !== null) continue;
    if (requireSubsection && subsection === undefined) continue;
    const loweredKey = token.key.toLowerCase();
    if (!keySet.has(loweredKey)) continue;
    const qualifiedKey =
      subsection === undefined
        ? `${loweredSection}.${loweredKey}`
        : `${loweredSection}.${subsection}.${loweredKey}`;
    return { key: qualifiedKey, source: path, line: token.startLine + 1 };
  }
  return undefined;
};

/** One config entry as git's config set holds it: `value` is `null` for a valueless key. */
export interface LocatedConfigEntry extends ValuelessEntry {
  readonly value: string | null;
}

/**
 * git's config-set read (`repo_config_get_*`): the LAST entry, by config-file
 * line, of `key` (case-insensitive) under the subsectionless `[<section>]` —
 * earlier entries are never parsed, so a malformed one followed by a valid
 * one is inert. Returns `undefined` when the key is absent.
 */
export const findLastEntry = async (
  ctx: Context,
  section: string,
  key: string,
): Promise<LocatedConfigEntry | undefined> => {
  const { tokens, source } = await readConfigEntry(ctx);
  return lastEntryIn(tokens, source, section, key);
};

/**
 * {@link findLastEntry} under `[<section> "<subsection>"]` — the subsection
 * matched case-sensitively, as git matches it — keyed `<section>.<subsection>.<key>`.
 */
export const findLastSubsectionEntry = async (
  ctx: Context,
  section: string,
  subsection: string,
  key: string,
): Promise<LocatedConfigEntry | undefined> => {
  const { tokens, source } = await readConfigEntry(ctx);
  let last: LocatedConfigEntry | undefined;
  for (const entry of entriesIn(tokens, source, section, key, subsection)) last = entry;
  return last;
};

/** Every entry of `key` under `[<section> "<subsection>"]`, in config-file order — git's per-entry config callback. */
export const findSubsectionEntries = async (
  ctx: Context,
  section: string,
  subsection: string,
  key: string,
): Promise<ReadonlyArray<LocatedConfigEntry>> => {
  const { tokens, source } = await readConfigEntry(ctx);
  return [...entriesIn(tokens, source, section, key, subsection)];
};

/** {@link findLastEntry} for each `[section, key]`, in order, from ONE config read. */
export const findLastEntries = async (
  ctx: Context,
  keys: ReadonlyArray<readonly [section: string, key: string]>,
): Promise<ReadonlyArray<LocatedConfigEntry | undefined>> => {
  const { tokens, source } = await readConfigEntry(ctx);
  return keys.map(([section, key]) => lastEntryIn(tokens, source, section, key));
};

const lastEntryIn = (
  tokens: ReadonlyArray<ConfigToken>,
  source: string,
  section: string,
  key: string,
): LocatedConfigEntry | undefined => {
  let last: LocatedConfigEntry | undefined;
  for (const entry of entriesIn(tokens, source, section, key)) last = entry;
  return last;
};

/** Every entry of `key` (case-insensitive) under `[<section>]` (or its `subsection`), in file order. */
function* entriesIn(
  tokens: ReadonlyArray<ConfigToken>,
  source: string,
  section: string,
  key: string,
  subsection?: string,
): Generator<LocatedConfigEntry> {
  const loweredKey = key.toLowerCase();
  const qualifiedSection =
    subsection === undefined ? section.toLowerCase() : `${section.toLowerCase()}.${subsection}`;
  const qualifiedKey = `${qualifiedSection}.${loweredKey}`;
  for (const { token } of sectionEntries(tokens, exactSection(section, subsection))) {
    if (token.key.toLowerCase() !== loweredKey) continue;
    yield { key: qualifiedKey, source, line: token.startLine + 1, value: token.value };
  }
}

/** Every entry of `key` under the subsectionless `[<section>]` of a config text already read, in file order. */
export const findEntriesIn = (
  raw: string,
  source: string,
  section: string,
  key: string,
): ReadonlyArray<LocatedConfigEntry> => [
  ...entriesIn(tokenizeConfig(raw, source), source, section, key),
];

/**
 * git's multi-valued read (`repo_config_get_value_multi`): every entry of
 * `key` (case-insensitive) under the subsectionless `[<section>]`, in
 * config-file order.
 */
export const findEntries = async (
  ctx: Context,
  section: string,
  key: string,
): Promise<ReadonlyArray<LocatedConfigEntry>> => {
  const { tokens, source } = await readConfigEntry(ctx);
  return [...entriesIn(tokens, source, section, key)];
};

const REFLOG_EXPIRE_SLOTS: Readonly<Record<string, 'total' | 'unreachable'>> = {
  reflogexpire: 'total',
  reflogexpireunreachable: 'unreachable',
};

/**
 * Every `[gc]` / `[gc "<pattern>"]` entry whose lowercased key is
 * `reflogExpire` or `reflogExpireUnreachable`, in file order — no value
 * parsing here, see `../../domain/reflog/expire-policy.js`. The subsection
 * is kept verbatim (case and `*` untouched); the qualified key folds it in
 * as-is, lowering only the section and key themselves.
 */
export const readReflogExpiryConfig = async (
  ctx: Context,
): Promise<ReadonlyArray<ReflogExpiryConfigEntry>> => {
  const { tokens, source } = await readConfigEntry(ctx);
  const entries: ReflogExpiryConfigEntry[] = [];
  for (const { token, subsection } of sectionEntries(tokens, anySubsectionOf('gc'))) {
    const entry = reflogExpiryEntry(token, subsection, source);
    if (entry !== undefined) entries.push(entry);
  }
  return entries;
};

/** A `[gc]` / `[gc "<pattern>"]` entry's reflog-expiry reading, or
 *  `undefined` when its key is neither `reflogExpire` nor
 *  `reflogExpireUnreachable`. */
const reflogExpiryEntry = (
  token: Extract<ConfigToken, { kind: 'entry' }>,
  subsection: string | undefined,
  source: string,
): ReflogExpiryConfigEntry | undefined => {
  const loweredKey = token.key.toLowerCase();
  const slot = REFLOG_EXPIRE_SLOTS[loweredKey];
  if (slot === undefined) return undefined;
  const key = subsection === undefined ? `gc.${loweredKey}` : `gc.${subsection}.${loweredKey}`;
  const line = token.startLine + 1;
  return { pattern: subsection, slot, value: token.value, key, source, line };
};

/** Minimum valid zlib compression level (synonym for the implementation default). */
export const ZLIB_MIN_LEVEL = -1;
/** Maximum valid zlib compression level. */
export const ZLIB_MAX_LEVEL = 9;

/** The discriminated failure from a compression-key validation scan. */
type CompressionFailure =
  | {
      readonly kind: 'numeric';
      readonly value: string;
      readonly reason: 'invalid unit' | 'out of range';
    }
  | { readonly kind: 'zlib'; readonly level: number };

/** One invalid compression entry returned by `findFirstInvalidCompression`. */
export interface InvalidCompressionEntry {
  readonly key: string;
  readonly source: string;
  readonly line: number;
  readonly failure: CompressionFailure;
}

const COMPRESSION_KEYS: ReadonlySet<string> = new Set(['loosecompression', 'compression']);

/**
 * Cold-path detection: walk the cached `[core]` (subsectionless) tokens in
 * file order and return the FIRST entry whose key is `loosecompression` or
 * `compression` that fails full compression validation (valueless, invalid
 * integer, or integer outside zlib's `-1..9`). Returns `undefined` when all
 * compression keys are absent or valid. Runs ONLY on a command's refusal path.
 */
export const findFirstInvalidCompression = async (
  ctx: Context,
): Promise<InvalidCompressionEntry | undefined> => {
  const { tokens, source: path } = await readConfigEntry(ctx);
  for (const { token } of sectionEntries(tokens, exactSection('core'))) {
    const loweredKey = token.key.toLowerCase();
    if (!COMPRESSION_KEYS.has(loweredKey)) continue;
    const qualifiedKey = `core.${loweredKey}`;
    const line = token.startLine + 1;
    if (token.value === null) {
      return {
        key: qualifiedKey,
        source: path,
        line,
        failure: { kind: 'numeric', value: '', reason: 'invalid unit' },
      };
    }
    const parsed = parseGitInt(token.value);
    if (!parsed.ok) {
      return {
        key: qualifiedKey,
        source: path,
        line,
        failure: { kind: 'numeric', value: token.value, reason: parsed.reason },
      };
    }
    if (parsed.value < ZLIB_MIN_LEVEL || parsed.value > ZLIB_MAX_LEVEL) {
      return {
        key: qualifiedKey,
        source: path,
        line,
        failure: { kind: 'zlib', level: parsed.value },
      };
    }
  }
  return undefined;
};

/** The `fsck.skipList` key is not a msg-id — it names an object-name list
 *  file, and git never offers it to its severity table. Lower-cased once,
 *  like every key half this walk compares. */
const FSCK_SKIP_LIST_KEY = 'skipList'.toLowerCase();

/** The section half of every `fsck.*` variable name, folded once. */
const FSCK_SECTION = 'fsck';

/**
 * The msg-id git grades: everything the variable name holds past `fsck.`. A
 * subsection contributes its own bytes plus the separating dot, so
 * `[fsck "SubName"] badTree` asks about `SubName.<folded key>` and an empty
 * subsection asks about `.<folded key>` — neither is a msg-id the catalogue
 * knows, and that is precisely why git refuses them.
 */
const composeFsckMsgId = (subsection: string | undefined, key: string): string =>
  subsection === undefined ? key.toLowerCase() : `${subsection}.${key.toLowerCase()}`;

/**
 * One graded `[fsck …]` entry, in the order the file holds it: either a msg-id
 * re-typing or a path `fsck.skipList` names.
 */
export type FsckConfigItem =
  | { readonly kind: 'severity'; readonly msgId: string; readonly severity: FsckConfiguredSeverity }
  | { readonly kind: 'skip-list'; readonly path: string };

/**
 * Every `[fsck …]` entry, graded LAZILY in file order. git reads the section
 * once and acts on each entry as it reaches it — grading a severity word,
 * opening a skip list — so the first fault in the FILE is the one that kills
 * the audit, with no precedence between the two kinds. Grading one item per
 * `next()` is what reproduces that: the caller opens the list an item names
 * before the walk grades anything after it.
 *
 * A subsection does not hide an entry from git, it only lengthens the msg-id
 * the entry asks about, so EVERY `[fsck …]` header is walked. A repeated
 * msg-id takes its LAST entry, and a repeated `skipList` ACCUMULATES — git
 * unions the lists into one oidset.
 */
export const readFsckConfigItems = async (ctx: Context): Promise<Iterable<FsckConfigItem>> => {
  const { tokens, source } = await readConfigEntry(ctx);
  return walkFsckEntries(tokens, source);
};

function* walkFsckEntries(
  tokens: ReadonlyArray<ConfigToken>,
  source: string,
): Generator<FsckConfigItem> {
  for (const { token, subsection } of sectionEntries(tokens, anySubsectionOf(FSCK_SECTION))) {
    yield gradeFsckEntry(composeFsckMsgId(subsection, token.key), token, source);
  }
}

/**
 * One entry's verdict. `fsck.skipList` is exempt from the msg-id grammar — it
 * names an object-name list file, not a check — but not from a value: git
 * routes it through `git_config_pathname`, whose `config_error_nonbool` kills
 * the audit on a valueless entry.
 */
const gradeFsckEntry = (
  msgId: string,
  token: Extract<ConfigToken, { kind: 'entry' }>,
  source: string,
): FsckConfigItem => {
  if (msgId !== FSCK_SKIP_LIST_KEY) {
    return { kind: 'severity', msgId, severity: readFsckSeverity(msgId, token, source) };
  }
  if (token.value === null) {
    throw configMissingValue(`fsck.${FSCK_SKIP_LIST_KEY}`, source, token.startLine + 1);
  }
  return { kind: 'skip-list', path: token.value };
};

/** One `[fsck]` entry's severity, or the refusal git dies with in its place. */
const readFsckSeverity = (
  msgId: string,
  token: Extract<ConfigToken, { kind: 'entry' }>,
  source: string,
): FsckConfiguredSeverity => {
  // `startLine` counts from 0; every config refusal names a PHYSICAL line,
  // which counts from 1.
  const line = token.startLine + 1;
  // A key with no `=` at all never reaches the msg-id catalogue: git reads the
  // value before it grades the id, and a valueless entry dies there — measured
  // against git 2.55.0, which answers `missing value for 'fsck.<key>'` even for
  // a key no check knows and even for a fatal one.
  if (token.value === null) {
    throw configMissingValue(`fsck.${msgId}`, source, line);
  }
  if (!CONFIGURABLE_MSG_IDS.has(msgId)) {
    throw fsckUnknownMsgId(msgId, source, line);
  }
  const severity = parseFsckSeverity(token.value);
  if (severity === undefined) {
    throw configInvalidEnumValue(`fsck.${msgId}`, source, token.value, line);
  }
  if (FATAL_MSG_IDS.has(msgId) && severity !== 'error') {
    throw fsckCannotDemote(msgId, token.value, source, line);
  }
  return severity;
};

/** One invalid `pack.window` / `pack.depth` / `pack.windowMemory` entry returned by `findFirstInvalidPackInt`. */
export interface InvalidPackIntEntry {
  readonly key: string;
  readonly source: string;
  readonly value: string;
  readonly reason: 'invalid unit' | 'out of range';
}

/**
 * Cold-path detection: walk the cached `[pack]` (subsectionless) tokens in
 * file order and return the FIRST `window` / `depth` / `windowMemory` entry
 * whose value fails git's integer grammar or its own key's range. `window`
 * and `depth` share the C `int` range `gc.auto` uses; `windowMemory` is
 * bounded only to non-negative — git's own unsigned-long range, not the C
 * `int` the other two keys share. Returns `undefined` when every recognised
 * entry is valid or none is present. Runs ONLY on a command's refusal path —
 * `readConfig` stays lenient and merges an invalid entry as absent (see
 * `mergePack`).
 */
export const findFirstInvalidPackInt = async (
  ctx: Context,
): Promise<InvalidPackIntEntry | undefined> => {
  const { tokens, source: path } = await readConfigEntry(ctx);
  for (const { token } of sectionEntries(tokens, exactSection('pack'))) {
    const lowered = token.key.toLowerCase();
    const check = packIntChecker(lowered);
    if (check === undefined) continue;
    const checked = check(token.value);
    if (checked.ok) continue;
    return {
      key: `pack.${lowered}`,
      source: path,
      value: token.value ?? '',
      reason: checked.reason,
    };
  }
  return undefined;
};

/**
 * Refuse with `CONFIG_BAD_NUMERIC_VALUE` when `pack.window`, `pack.depth` or
 * `pack.windowMemory` holds a value git's integer grammar (or that key's own
 * range) refuses — the pack-config sibling of `assertValidGcNumberConfig`.
 */
export const assertValidPackIntConfig = async (ctx: Context): Promise<void> => {
  const found = await findFirstInvalidPackInt(ctx);
  if (found !== undefined) {
    throw configBadNumericValue(found.key, found.source, found.value, found.reason);
  }
};

const MAX_TREE_DEPTH_KEY = 'maxtreedepth';

/**
 * One invalid entry from either repo-settings-class finder
 * (`findLastInvalidMaxTreeDepth`, `findLastInvalidDeltaBaseCacheLimit`) —
 * git validates both keys in the same function (`prepare_repo_settings`),
 * and both finders share this exact shape.
 */
export interface InvalidNumericEntry {
  readonly key: string;
  readonly source: string;
  readonly value: string;
  readonly reason: 'invalid unit' | 'out of range';
}

/**
 * Cold-path detection for `core.maxTreeDepth`: walk the cached `[core]`
 * (subsectionless) tokens in file order and validate only the LAST
 * `maxtreedepth` entry — not the first, unlike `findFirstInvalidCompression`
 * above. This is forced by git, not a stylistic choice: git resolves
 * `core.maxTreeDepth` through its cached config-set lookup (last write wins),
 * not through the streaming `git_default_config` callback the other `[core]`
 * keys ride, so an earlier malformed line that a later valid line overrides
 * is never observed. `core.compression`, by contrast, dies on any malformed
 * line regardless of what follows it. Returns `undefined` when the key is
 * absent or its last entry is valid. Runs ONLY on a command's refusal path.
 */
export const findLastInvalidMaxTreeDepth = (
  ctx: Context,
): Promise<InvalidNumericEntry | undefined> =>
  findLastInvalidRepoInt(ctx, 'core', MAX_TREE_DEPTH_KEY);

type CIntResult =
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly reason: InvalidNumericEntry['reason'] };

/** git's `git_config_int` grammar: the value it parses, or why it dies on `value`. */
const cIntOf = (value: string | null): CIntResult => {
  const parsed = parseGitInt(value);
  if (!parsed.ok) return parsed;
  // The C-`int` narrowing sits here, on top of `parseGitInt`: `parseGitInt`'s own
  // bounds are int64, so a magnitude like 4294967296 comes back `ok` from it —
  // this comparison is what turns that into `out of range`.
  if (parsed.value < GIT_C_INT_MIN || parsed.value > GIT_C_INT_MAX) {
    return { ok: false, reason: 'out of range' };
  }
  return parsed;
};

const cIntRefusal = (value: string | null): InvalidNumericEntry['reason'] | undefined => {
  const parsed = cIntOf(value);
  return parsed.ok ? undefined : parsed.reason;
};

/**
 * git's `repo_cfg_int` (`prepare_repo_settings`): the LAST entry of
 * `<section>.<key>` under the C-`int` grammar. Returns it when git would die
 * on it, else `undefined`. Runs ONLY on a command's refusal path.
 */
export const findLastInvalidRepoInt = async (
  ctx: Context,
  section: string,
  key: string,
): Promise<InvalidNumericEntry | undefined> => {
  const last = await findLastEntry(ctx, section, key);
  if (last === undefined) return undefined;
  const reason = cIntRefusal(last.value);
  if (reason === undefined) return undefined;
  return { key: last.key, source: last.source, value: last.value ?? '', reason };
};

/**
 * Cold-path detection for `core.deltaBaseCacheLimit`: same last-wins model as
 * {@link findLastInvalidMaxTreeDepth} (git resolves both through its cached
 * config-set lookup), but git's unsigned-long grammar — reusing
 * `checkGitUnsignedLong`, the same bound `pack.windowMemory` uses — so
 * a negative value is `'invalid unit'` (this key has no signed
 * representation to be "out of range" of) and only a magnitude past
 * `GIT_UINT64_MAX` is `'out of range'`. Runs ONLY on a command's refusal
 * path — this is the eager twin of the lenient `applyDeltaBaseCacheLimitEntry`.
 */
export const findLastInvalidDeltaBaseCacheLimit = (
  ctx: Context,
): Promise<InvalidNumericEntry | undefined> =>
  findLastInvalidCoreUnsignedLong(ctx, DELTA_BASE_CACHE_LIMIT_KEY);

/**
 * git's config-set read of `core.<key>` under the unsigned-long grammar: the
 * LAST entry, returned when git would die on it, else `undefined`.
 */
const findLastInvalidCoreUnsignedLong = async (
  ctx: Context,
  key: string,
): Promise<InvalidNumericEntry | undefined> => {
  const last = await findLastEntry(ctx, 'core', key);
  if (last === undefined) return undefined;
  const checked = checkGitUnsignedLong(last.value);
  if (checked.ok) return undefined;
  return { key: last.key, source: last.source, value: last.value ?? '', reason: checked.reason };
};

/**
 * Cold-path detection for `core.packedGitWindowSize` / `core.packedGitLimit`:
 * git reads each through its config set (`prepare_repo_settings`), so only a
 * key's LAST entry is parsed — a malformed entry a valid one follows is
 * inert — and `packedGitWindowSize` is read before `packedGitLimit`, whatever
 * their file order. Returns the first of the two (in that reading order)
 * whose last value fails git's unsigned-long grammar, with its 1-based line,
 * or `undefined`. Runs ONLY on a command's refusal path — `readConfig` stays
 * lenient.
 */
export const findLastInvalidPackedGitBound = async (
  ctx: Context,
): Promise<(InvalidNumericEntry & { readonly line: number }) | undefined> => {
  // Both reads start on one tick, so they share one config read.
  const entries = await Promise.all(
    PACKED_GIT_READING_ORDER.map((key) => findLastEntry(ctx, 'core', key)),
  );
  for (const last of entries) {
    if (last === undefined) continue;
    const checked = checkGitUnsignedLong(last.value);
    if (checked.ok) continue;
    const { key: qualifiedKey, source, line, value } = last;
    return { key: qualifiedKey, source, value: value ?? '', reason: checked.reason, line };
  }
  return undefined;
};

/**
 * Cold-path detection for `core.bigFileThreshold`: git reads it through its
 * config set (`repo_settings_get_big_file_threshold`), so only the LAST entry
 * is parsed, under the unsigned-long grammar. Returns that entry when it
 * fails, else `undefined`. Runs ONLY on a command's refusal path —
 * `readConfig` stays lenient.
 */
export const findLastInvalidBigFileThreshold = (
  ctx: Context,
): Promise<InvalidNumericEntry | undefined> =>
  findLastInvalidCoreUnsignedLong(ctx, BIG_FILE_THRESHOLD_KEY);

type MutableGpgSsh = { program?: string; allowedSignersFile?: string; revocationFile?: string };

type MutableGpg = {
  format?: 'openpgp' | 'ssh' | 'x509';
  program?: string;
  ssh?: MutableGpgSsh;
};

const GPG_SSH_FIELDS: ReadonlyMap<string, keyof MutableGpgSsh> = new Map(
  (['program', 'allowedSignersFile', 'revocationFile'] as const).map((field) => [
    field.toLowerCase(),
    field,
  ]),
);

type MutableTrailer = { separators?: string; keys?: ReadonlyMap<string, string | undefined> };

interface MutableParsedConfig {
  core?: MutableCore;
  user?: { name?: string; email?: string; signingKey?: string };
  remote?: Map<
    string,
    {
      url?: string;
      pushUrl?: string;
      fetch?: string[];
      promisor?: boolean;
      partialCloneFilter?: string;
    }
  >;
  remotePushDefault?: string;
  branch?: Map<
    string,
    { remote?: string; merge?: string; merges?: ReadonlyArray<string>; pushRemote?: string }
  >;
  submodule?: Map<string, { url?: string; active?: boolean; update?: string }>;
  merge?: Map<string, { name?: string; driver?: string; recursive?: string }>;
  diff?: Map<string, DiffDriverEntry>;
  filter?: Map<string, { clean?: string; smudge?: string; process?: string; required?: boolean }>;
  extensions?: { partialClone?: string };
  commit?: { gpgSign?: boolean; cleanup?: SequencerCleanup };
  tag?: { gpgSign?: boolean };
  pack?: MutablePack;
  gc?: MutableGc;
  push?: { gpgSign?: 'true' | 'false' | 'if-asked'; default?: PushDefaultMode };
  gpg?: MutableGpg;
  mailmap?: { file?: string; blob?: string };
  trailer?: MutableTrailer;
}

const dispatchSubsection = (acc: MutableParsedConfig, sec: IniSection, name: string): void => {
  // Case-insensitive section match, as git does; the subsection `name` stays
  // case-sensitive, also as git does.
  const section = sec.section.toLowerCase();
  if (section === 'remote') {
    if (isRegistrableRemoteName(name)) mergeRemote(acc, name, sec);
  } else if (section === 'branch') mergeBranch(acc, name, sec);
  else if (section === 'submodule') mergeSubmodule(acc, name, sec);
  else if (section === 'merge') mergeMergeDriver(acc, name, sec);
  else if (section === 'diff') mergeDiffDriver(acc, name, sec);
  else if (section === 'filter') mergeFilterDriver(acc, name, sec);
  else if (section === 'gpg') mergeGpgSsh(acc, name, sec);
  else if (section === 'trailer') mergeTrailerKey(acc, name, sec);
};

const dispatchSection = (acc: MutableParsedConfig, sec: IniSection): void => {
  // git matches section names case-insensitively (subsection names are
  // case-sensitive), so `[CORE]` is `[core]`. Normalise here rather than at the
  // tokenizer: the config writer reconstructs headers from the token's section
  // and must preserve the author's casing on write, exactly as git does.
  const section = sec.section.toLowerCase();
  if (sec.subsection !== undefined) {
    dispatchSubsection(acc, sec, sec.subsection);
  } else if (section === 'remote') {
    mergeRemoteTopLevel(acc, sec);
  } else if (section === 'core') {
    mergeCore(acc, sec);
  } else if (section === 'user') {
    mergeUser(acc, sec);
  } else if (section === 'extensions') {
    mergeExtensions(acc, sec);
  } else if (section === 'commit') {
    mergeCommit(acc, sec);
  } else if (section === 'tag') {
    mergeTag(acc, sec);
  } else if (section === 'pack') {
    mergePack(acc, sec);
  } else if (section === 'gc') {
    mergeGc(acc, sec);
  } else if (section === 'push') {
    mergePush(acc, sec);
  } else if (section === 'gpg') {
    mergeGpg(acc, sec);
  } else if (section === 'mailmap') {
    mergeMailmap(acc, sec);
  } else if (section === 'trailer') {
    mergeTrailer(acc, sec);
  }
};

const assembleParsed = (sections: ReadonlyArray<IniSection>): ParsedConfig => {
  const acc: MutableParsedConfig = {};
  for (const sec of sections) {
    dispatchSection(acc, sec);
  }
  return finalize(acc);
};

type MutableCore = {
  bare?: boolean;
  excludesFile?: string;
  attributesFile?: string;
  logAllRefUpdates?: boolean | 'always';
  autoCrlf?: boolean | 'input';
  eol?: CoreEol;
  safeCrlf?: boolean | 'warn';
  hooksPath?: string;
  notesRef?: string;
  sparseCheckout?: boolean;
  sparseCheckoutCone?: boolean;
  ignoreCase?: boolean;
  fileMode?: boolean;
  quotePath?: boolean;
  trustCtime?: boolean;
  checkStat?: CheckStat;
  symlinks?: boolean;
  looseCompression?: number;
  maxTreeDepth?: number;
  sshCommand?: string;
  commentString?: string;
  deltaBaseCacheLimit?: number;
  packedGitWindowSize?: number;
  packedGitLimit?: number;
  bigFileThreshold?: number;
  abbrev?: 'auto' | 'full' | number;
  untrackedCache?: boolean;
  /** Transient: true when looseCompression was set via loosecompression key (not compression).
   *  Dropped by finalizeCore. Guards order-independent precedence: loosecompression > compression. */
  looseCompressionFromLoose?: boolean;
};

/**
 * Apply core.loosecompression / core.compression with order-independent precedence.
 * loosecompression always wins; compression sets only when loosecompression was never seen.
 * valued-but-invalid int merges as absent (lenient; eager gate handles the valueless case).
 */
const applyLooseCompressionEntry = (
  core: MutableCore,
  lowered: string,
  value: string,
): MutableCore | undefined => {
  const r = parseGitInt(value);
  if (!r.ok) return undefined;
  if (lowered === 'loosecompression') {
    // loosecompression always wins — overrides any prior compression-derived value
    return { ...core, looseCompression: r.value, looseCompressionFromLoose: true };
  }
  // compression: set only if loosecompression has not already claimed the field
  if (core.looseCompressionFromLoose === true) return undefined;
  return { ...core, looseCompression: r.value };
};

/**
 * Apply `core.maxTreeDepth`: parse with `parseGitInt`, narrow to the C `int`
 * range, and merge the field as absent (`undefined`) on any failure. Stays
 * lenient by design — `readConfig` is total, so the refusal for an invalid
 * value lives in `resolveMaxTreeDepth`, a separate read of the same cached
 * tokens.
 */
const applyMaxTreeDepthEntry = (core: MutableCore, value: string): MutableCore | undefined => {
  const parsed = parseGitInt(value);
  if (!parsed.ok) return undefined;
  if (parsed.value < GIT_C_INT_MIN || parsed.value > GIT_C_INT_MAX) return undefined;
  return { ...core, maxTreeDepth: parsed.value };
};

const DELTA_BASE_CACHE_LIMIT_KEY = 'deltabasecachelimit';

/**
 * Apply `core.deltaBaseCacheLimit`: git's unsigned-long grammar, reusing
 * `checkGitUnsignedLong` — the same bound `pack.windowMemory` uses
 * (decimal / hex / octal, one optional k/m/g unit, negative refused). Merges
 * as absent on any failure — this is the LENIENT read only; the eager
 * refusal for a malformed value is a separate finder, not added here.
 */
const applyDeltaBaseCacheLimitEntry = (
  core: MutableCore,
  value: string,
): MutableCore | undefined => {
  const checked = checkGitUnsignedLong(value);
  return checked.ok ? { ...core, deltaBaseCacheLimit: checked.value } : undefined;
};

const PACKED_GIT_WINDOW_SIZE_KEY = 'packedgitwindowsize';
const PACKED_GIT_LIMIT_KEY = 'packedgitlimit';
/** `prepare_repo_settings` reads the window size before the limit. */
const PACKED_GIT_READING_ORDER = [PACKED_GIT_WINDOW_SIZE_KEY, PACKED_GIT_LIMIT_KEY] as const;

/**
 * Apply `core.packedGitWindowSize` / `core.packedGitLimit`: git's
 * unsigned-long grammar, reusing `checkGitUnsignedLong` exactly as
 * {@link applyDeltaBaseCacheLimitEntry} does. Merges as absent on any
 * failure — this is the LENIENT read only; the eager refusal for a
 * malformed value is `findLastInvalidPackedGitBound`, not added here.
 */
const applyPackedGitBoundEntry = (
  core: MutableCore,
  field: 'packedGitWindowSize' | 'packedGitLimit',
  value: string,
): MutableCore | undefined => {
  const checked = checkGitUnsignedLong(value);
  return checked.ok ? { ...core, [field]: checked.value } : undefined;
};

const BIG_FILE_THRESHOLD_KEY = 'bigfilethreshold';

/**
 * Apply `core.bigFileThreshold`: git's unsigned-long grammar, reusing
 * `checkGitUnsignedLong` exactly as {@link applyDeltaBaseCacheLimitEntry}
 * does. Merges as absent on any failure — this is the LENIENT read only; the
 * refusal for a malformed value is `findLastInvalidBigFileThreshold`, run
 * where git first reads the key.
 */
const applyBigFileThresholdEntry = (core: MutableCore, value: string): MutableCore | undefined => {
  const checked = checkGitUnsignedLong(value);
  return checked.ok ? { ...core, bigFileThreshold: checked.value } : undefined;
};

const ABBREV_KEY = 'abbrev';
const MIN_ABBREV_LENGTH = 4;
const FALSE_BOOLEAN_TEXTS: ReadonlySet<string> = new Set(['', 'no', 'false', 'off']);

type AbbrevVerdict =
  | { readonly ok: true; readonly value: 'auto' | 'full' | number }
  | { readonly ok: false; readonly reason: 'invalid unit' | 'out of range' };

/**
 * git's `core.abbrev` grammar (`environment.c`): `auto`, a false-boolean text
 * (full length), else an integer of at least 4 — anything else is a refusal.
 */
const classifyAbbrev = (value: string): AbbrevVerdict => {
  const lowered = value.toLowerCase();
  if (lowered === 'auto') return { ok: true, value: 'auto' };
  if (FALSE_BOOLEAN_TEXTS.has(lowered)) return { ok: true, value: 'full' };
  const parsed = parseGitInt(value);
  if (!parsed.ok) return { ok: false, reason: parsed.reason };
  if (parsed.value < MIN_ABBREV_LENGTH || parsed.value > GIT_C_INT_MAX) {
    return { ok: false, reason: 'out of range' };
  }
  return { ok: true, value: parsed.value };
};

const applyAbbrevEntry = (core: MutableCore, value: string): MutableCore | undefined => {
  const verdict = classifyAbbrev(value);
  return verdict.ok ? { ...core, abbrev: verdict.value } : undefined;
};

type AbbrevRefusal = Extract<DiffKeyRefusal, { readonly kind: 'numeric' | 'valueless' }>;

const abbrevRefusalOf = (
  { line, value }: { readonly line: number; readonly value: string | null },
  source: string,
): AbbrevRefusal | undefined => {
  const key = 'core.abbrev';
  if (value === null) return { kind: 'valueless', entry: { key, source, line } };
  const verdict = classifyAbbrev(value);
  if (verdict.ok) return undefined;
  return { kind: 'numeric', entry: { key, source, line, value, reason: verdict.reason } };
};

/**
 * The first `core.abbrev` entry git refuses: it dies on each entry as it reads
 * it, so a later valid entry does not rescue an earlier bad one.
 */
export const findFirstInvalidAbbrev = async (ctx: Context): Promise<AbbrevRefusal | undefined> => {
  const { tokens, source } = await readConfigEntry(ctx);
  for (const entry of entriesIn(tokens, source, 'core', ABBREV_KEY)) {
    const refusal = abbrevRefusalOf(entry, source);
    if (refusal !== undefined) return refusal;
  }
  return undefined;
};

/**
 * Refuse with `CONFIG_BAD_NUMERIC_VALUE` or, for a valueless key,
 * `CONFIG_MISSING_VALUE`, for callers that run behind no eager gate.
 */
export const assertValidAbbrevConfig = async (ctx: Context): Promise<void> => {
  const refusal = await findFirstInvalidAbbrev(ctx);
  if (refusal === undefined) return;
  if (refusal.kind === 'valueless') {
    const { key, source, line } = refusal.entry;
    throw configMissingValue(key, source, line);
  }
  const { key, source, value, reason } = refusal.entry;
  throw configBadNumericValue(key, source, value, reason);
};

// One map is BOTH the key set and the field dispatch: a new boolean key
// cannot join the set without naming its target field, so a silent
// mis-assignment is structurally impossible.
const CORE_BOOLEAN_FIELDS: Readonly<
  Record<
    string,
    | 'bare'
    | 'sparseCheckout'
    | 'sparseCheckoutCone'
    | 'ignoreCase'
    | 'fileMode'
    | 'quotePath'
    | 'trustCtime'
    | 'symlinks'
  >
> = {
  bare: 'bare',
  filemode: 'fileMode',
  ignorecase: 'ignoreCase',
  quotepath: 'quotePath',
  sparsecheckout: 'sparseCheckout',
  sparsecheckoutcone: 'sparseCheckoutCone',
  symlinks: 'symlinks',
  trustctime: 'trustCtime',
};

const CORE_BOOLEAN_KEYS = new Set([
  'logallrefupdates',
  'autocrlf',
  'safecrlf',
  ...Object.keys(CORE_BOOLEAN_FIELDS),
]);

/** Handles the `[core]` keys whose value is boolean-typed (or the `always` tri-state). */
const applyCoreBooleanEntry = (
  core: MutableCore,
  lowered: string,
  value: string | null,
): MutableCore | undefined => {
  if (lowered === 'logallrefupdates') {
    const parsed = parseLogAllRefUpdates(value);
    return parsed === undefined ? undefined : { ...core, logAllRefUpdates: parsed };
  }
  if (lowered === 'autocrlf') {
    const parsed = parseBooleanOrLiteral(value, 'input');
    return parsed === undefined ? undefined : { ...core, autoCrlf: parsed };
  }
  if (lowered === 'safecrlf') {
    const parsed = parseBooleanOrLiteral(value, 'warn');
    return parsed === undefined ? undefined : { ...core, safeCrlf: parsed };
  }
  const field = CORE_BOOLEAN_FIELDS[lowered];
  // Stryker disable next-line ConditionalExpression: equivalent — callers gate on CORE_BOOLEAN_KEYS, which is derived from CORE_BOOLEAN_FIELDS plus the tri-state handled above, so no key without a field mapping can reach this line; the branch exists only to narrow the Record lookup's type.
  if (field === undefined) return undefined;
  const parsed = parseGitBoolean(value);
  if (!parsed.ok) return undefined;
  return { ...core, [field]: parsed.value };
};

const AUTO_COMMENT = 'auto';
const COMMENT_KEYS: ReadonlySet<string> = new Set(['commentchar', 'commentstring']);

/** git sets `core_eol` on every `core.eol` line: an unrecognised, empty or valueless one unsets an earlier value. */
const applyCoreEol = (core: MutableCore, value: string | null): MutableCore => {
  const lowered = value?.toLowerCase();
  const eol = CORE_EOL_VALUES.find((candidate) => candidate === lowered);
  if (eol !== undefined) return { ...core, eol };
  const { eol: _unset, ...rest } = core;
  return rest;
};

/** Either spelling sets the one comment string; `auto`, an empty value or a valueless key leaves none. */
const applyCoreComment = (core: MutableCore, value: string | null): MutableCore => {
  if (value && value.toLowerCase() !== AUTO_COMMENT) return { ...core, commentString: value };
  const { commentString: _unset, ...rest } = core;
  return rest;
};

/** git leaves `check_stat` alone on a line that is neither `default` nor `minimal`. */
const applyCoreCheckStat = (core: MutableCore, value: string | null): MutableCore | undefined => {
  const parsed = parseCheckStat(value);
  return parsed === undefined ? undefined : { ...core, checkStat: parsed };
};

/** The last `core.untrackedCache` line wins; `keep`, a non-boolean or a valueless key restores the default. */
const applyCoreUntrackedCache = (core: MutableCore, value: string | null): MutableCore => {
  const parsed = value === null ? undefined : parseGitBoolean(value);
  if (parsed?.ok) return { ...core, untrackedCache: parsed.value };
  const { untrackedCache: _unset, ...rest } = core;
  return rest;
};

/**
 * Apply one [core] entry to a mutable core accumulator. Returns the updated
 * accumulator, or `undefined` when the key is not recognised (so the caller
 * can avoid promoting `acc.core` from `undefined` to `{}` on irrelevant keys).
 */
const applyCoreEntry = (
  core: MutableCore,
  lowered: string,
  value: string | null,
): MutableCore | undefined => {
  if (CORE_BOOLEAN_KEYS.has(lowered)) return applyCoreBooleanEntry(core, lowered, value);
  if (lowered === 'eol') return applyCoreEol(core, value);
  if (COMMENT_KEYS.has(lowered)) return applyCoreComment(core, value);
  if (lowered === 'untrackedcache') return applyCoreUntrackedCache(core, value);
  if (lowered === 'checkstat') return applyCoreCheckStat(core, value);
  // String-typed and int-typed fields skip null (valueless key treated as absent).
  if (value === null) return undefined;
  if (lowered === 'excludesfile') return { ...core, excludesFile: value };
  if (lowered === 'attributesfile') return { ...core, attributesFile: value };
  if (lowered === 'hookspath') return { ...core, hooksPath: value };
  if (lowered === 'notesref') return { ...core, notesRef: value };
  if (lowered === 'sshcommand') return { ...core, sshCommand: value };
  return applyCoreParsedEntry(core, lowered, value);
};

/** Handles the `[core]` keys whose value goes through a dedicated numeric grammar. */
const applyCoreParsedEntry = (
  core: MutableCore,
  lowered: string,
  value: string,
): MutableCore | undefined => {
  if (lowered === 'loosecompression' || lowered === 'compression') {
    return applyLooseCompressionEntry(core, lowered, value);
  }
  if (lowered === MAX_TREE_DEPTH_KEY) return applyMaxTreeDepthEntry(core, value);
  if (lowered === DELTA_BASE_CACHE_LIMIT_KEY) return applyDeltaBaseCacheLimitEntry(core, value);
  if (lowered === PACKED_GIT_WINDOW_SIZE_KEY) {
    return applyPackedGitBoundEntry(core, 'packedGitWindowSize', value);
  }
  if (lowered === PACKED_GIT_LIMIT_KEY)
    return applyPackedGitBoundEntry(core, 'packedGitLimit', value);
  if (lowered === BIG_FILE_THRESHOLD_KEY) return applyBigFileThresholdEntry(core, value);
  if (lowered === ABBREV_KEY) return applyAbbrevEntry(core, value);
  return undefined;
};

const mergeCore = (acc: { core?: MutableCore }, sec: IniSection): void => {
  for (const { key, value } of sec.entries) {
    // Git config keys are case-insensitive; the parser preserves casing,
    // so we lowercase here for comparison.
    // `{ ...undefined }` is `{}`, so the spread alone handles the first write.
    const updated = applyCoreEntry(acc.core ?? {}, key.toLowerCase(), value);
    if (updated !== undefined) acc.core = updated;
  }
};

// The literal `always` is a third state beyond git's boolean values; a null
// value (valueless key) is boolean-true. Anything else falls through to the
// standard boolean parse; a refusal there leaves the field absent (`undefined`).
const parseLogAllRefUpdates = (value: string | null): boolean | 'always' | undefined => {
  if (value !== null && value.toLowerCase() === 'always') return 'always';
  const parsed = parseGitBoolean(value);
  return parsed.ok ? parsed.value : undefined;
};

// Git's tri-state keys: one literal (matched case-insensitively) beyond the
// boolean grammar; a refusal there leaves the field absent (`undefined`).
const parseBooleanOrLiteral = <L extends string>(
  value: string | null,
  literal: L,
): boolean | L | undefined => {
  if (value !== null && value.toLowerCase() === literal) return literal;
  const parsed = parseGitBoolean(value);
  return parsed.ok ? parsed.value : undefined;
};

const mergeUser = (
  acc: { user?: { name?: string; email?: string; signingKey?: string } },
  sec: IniSection,
): void => {
  for (const { key, value } of sec.entries) {
    // String-typed fields skip null (valueless key treated as absent).
    if (value === null) continue;
    if (key === 'name') {
      // `{ ...undefined }` is `{}`, so the spread alone handles the first write.
      acc.user = { ...acc.user, name: value };
    } else if (key === 'email') {
      acc.user = { ...acc.user, email: value };
    } else if (key.toLowerCase() === 'signingkey') {
      acc.user = { ...acc.user, signingKey: value };
    }
  }
};

interface MutableRemote {
  url?: string;
  pushUrl?: string;
  fetch?: string[];
  push?: string[];
  promisor?: boolean;
  partialCloneFilter?: string;
}

/** The remote keys carrying a single string, by their lower-cased config name. */
const REMOTE_STRING_KEYS: ReadonlyMap<string, 'url' | 'pushUrl' | 'partialCloneFilter'> = new Map([
  ['url', 'url'],
  ['pushurl', 'pushUrl'],
  ['partialclonefilter', 'partialCloneFilter'],
]);

/** The remote keys carrying a list, every valued entry appending in config order. */
const REMOTE_LIST_KEYS: ReadonlyMap<string, 'fetch' | 'push'> = new Map([
  ['fetch', 'fetch'],
  ['push', 'push'],
]);

const applyRemoteEntry = (acc: MutableRemote, key: string, value: string | null): void => {
  // Git config keys are case-insensitive — compare on the lower-cased key.
  const lowered = key.toLowerCase();
  if (lowered === 'promisor') {
    const parsed = parseGitBoolean(value);
    if (parsed.ok) acc.promisor = parsed.value;
    return;
  }
  // Every key below is string- or list-typed, and skips null (a valueless key
  // is treated as absent).
  if (value === null) return;
  const stringField = REMOTE_STRING_KEYS.get(lowered);
  if (stringField !== undefined) {
    acc[stringField] = value;
    return;
  }
  // `mergeRemote` pre-seeds both list fields, so a matched key always appends.
  const listField = REMOTE_LIST_KEYS.get(lowered);
  if (listField !== undefined) acc[listField]?.push(value);
};

const compactRemote = (mutable: MutableRemote): MutableRemote => {
  const merged: MutableRemote = {};
  if (mutable.url !== undefined) merged.url = mutable.url;
  if (mutable.pushUrl !== undefined) merged.pushUrl = mutable.pushUrl;
  if (mutable.fetch !== undefined && mutable.fetch.length > 0) merged.fetch = mutable.fetch;
  if (mutable.push !== undefined && mutable.push.length > 0) merged.push = mutable.push;
  if (mutable.promisor !== undefined) merged.promisor = mutable.promisor;
  if (mutable.partialCloneFilter !== undefined) {
    merged.partialCloneFilter = mutable.partialCloneFilter;
  }
  return merged;
};

const mergeRemote = (
  acc: { remote?: Map<string, MutableRemote> },
  name: string,
  sec: IniSection,
): void => {
  acc.remote ??= new Map();
  const current = acc.remote.get(name) ?? {};
  const mutable: MutableRemote = {
    ...current,
    fetch: current.fetch ? [...current.fetch] : [],
    push: current.push ? [...current.push] : [],
  };
  for (const { key, value } of sec.entries) applyRemoteEntry(mutable, key, value);
  acc.remote.set(name, compactRemote(mutable));
};

/** git's `handle_config` (remote.c) skips every `remote.<name>.*` entry whose name begins with `/`. */
const isRegistrableRemoteName = (name: string): boolean => !name.startsWith('/');

// `[remote]` (no subsection) — distinct from `[remote "<name>"]`. Only `pushDefault` lives here;
// per-remote `pushDefault` is not read (pinned: `[remote "x"] pushDefault` is ignored by git).
const mergeRemoteTopLevel = (acc: { remotePushDefault?: string }, sec: IniSection): void => {
  for (const { key, value } of sec.entries) {
    if (value !== null && key.toLowerCase() === 'pushdefault') acc.remotePushDefault = value;
  }
};

type MutableBranch = {
  remote?: string;
  merge?: string;
  merges?: ReadonlyArray<string>;
  pushRemote?: string;
};

const applyBranchEntry = (next: MutableBranch, key: string, value: string): void => {
  if (key === 'remote') next.remote = value;
  else if (key === 'merge') {
    // git's upstream is `merge[0]`: the first value read.
    next.merge ??= value;
    next.merges = [...(next.merges ?? []), value];
  }
  // Git config keys are case-insensitive; compare pushRemote on the lower-cased key.
  else if (key.toLowerCase() === 'pushremote') next.pushRemote = value;
};

const mergeBranch = (
  acc: { branch?: Map<string, MutableBranch> },
  name: string,
  sec: IniSection,
): void => {
  acc.branch ??= new Map();
  const current = acc.branch.get(name) ?? {};
  const next: MutableBranch = { ...current };
  for (const { key, value } of sec.entries) {
    // String-typed fields skip null (valueless key treated as absent).
    if (value !== null) applyBranchEntry(next, key, value);
  }
  acc.branch.set(name, next);
};

type MutableSubmodule = { url?: string; active?: boolean; update?: string };

const applySubmoduleEntry = (next: MutableSubmodule, key: string, value: string | null): void => {
  const lowered = key.toLowerCase();
  if (lowered === 'active') {
    const parsed = parseGitBoolean(value);
    if (parsed.ok) next.active = parsed.value;
    return;
  }
  // String-typed fields skip null (valueless key treated as absent).
  if (value === null) return;
  if (lowered === 'url') next.url = value;
  else if (lowered === 'update') next.update = value;
};

const mergeSubmodule = (
  acc: { submodule?: Map<string, MutableSubmodule> },
  name: string,
  sec: IniSection,
): void => {
  acc.submodule ??= new Map();
  const next: MutableSubmodule = { ...(acc.submodule.get(name) ?? {}) };
  for (const { key, value } of sec.entries) applySubmoduleEntry(next, key, value);
  acc.submodule.set(name, next);
};

const mergeMergeDriver = (
  acc: { merge?: Map<string, { name?: string; driver?: string; recursive?: string }> },
  name: string,
  sec: IniSection,
): void => {
  acc.merge ??= new Map();
  const next: { name?: string; driver?: string; recursive?: string } = {
    ...(acc.merge.get(name) ?? {}),
  };
  for (const { key, value } of sec.entries) {
    // String-typed fields skip null (valueless key treated as absent).
    if (value === null) continue;
    const lowered = key.toLowerCase();
    if (lowered === 'name') next.name = value;
    else if (lowered === 'driver') next.driver = value;
    else if (lowered === 'recursive') next.recursive = value;
  }
  acc.merge.set(name, next);
};

type DiffDriverEntry = {
  textconv?: string;
  cachetextconv?: boolean;
  binary?: boolean;
  heading?: HeadingRule;
  algorithm?: DiffAlgorithm;
};

/**
 * `diff.<name>.binary`'s tristate: `auto` (case-insensitively) resets the
 * field back to "let the content sniff decide" — the SAME state an unset key
 * already leaves it in — rather than being just another accepted literal
 * (unlike `core.logAllRefUpdates`'s `always` or `push.gpgSign`'s
 * `if-asked`, which are genuinely distinct third states). An eagerly-refused
 * invalid value (`assertEagerConfigValid`'s `findFirstInvalidDiffBinary`)
 * never reaches an operational read through this path; the `config`
 * porcelain can, so an invalid value still just leaves the field untouched
 * here rather than throwing.
 */
const applyDiffBinaryEntry = (next: DiffDriverEntry, value: string | null): void => {
  if (value !== null && value.toLowerCase() === 'auto') {
    delete next.binary;
    return;
  }
  const parsed = parseGitBoolean(value);
  if (parsed.ok) next.binary = parsed.value;
};

/** An unknown name is not refused: git keeps the last value and then matches by none. */
const applyDiffAlgorithmEntry = (next: DiffDriverEntry, value: string | null): void => {
  const parsed = value === null ? undefined : diffAlgorithmValue(value);
  if (parsed === undefined) delete next.algorithm;
  else next.algorithm = parsed;
};

const applyDiffHeadingEntry = (
  next: DiffDriverEntry,
  dialect: HeadingRule['dialect'],
  value: string | null,
): void => {
  if (value !== null) next.heading = { patterns: value, dialect };
};

const applyDiffDriverEntry = (next: DiffDriverEntry, key: string, value: string | null): void => {
  const lowered = key.toLowerCase();
  if (lowered === 'textconv') {
    // String-typed field: skip null (valueless key treated as absent).
    if (value === null) return;
    next.textconv = value;
  } else if (lowered === 'cachetextconv') {
    const parsed = parseGitBoolean(value);
    if (parsed.ok) next.cachetextconv = parsed.value;
  } else if (lowered === 'binary') {
    applyDiffBinaryEntry(next, value);
  } else if (lowered === 'funcname') {
    applyDiffHeadingEntry(next, 'basic', value);
  } else if (lowered === 'xfuncname') {
    applyDiffHeadingEntry(next, 'extended', value);
  } else if (lowered === 'algorithm') {
    applyDiffAlgorithmEntry(next, value);
  }
};

const mergeDiffDriver = (
  acc: { diff?: Map<string, DiffDriverEntry> },
  name: string,
  sec: IniSection,
): void => {
  // git knows a driver only by its keys, so a bare header leaves `diff.default` in charge.
  if (sec.entries.length === 0) return;
  acc.diff ??= new Map();
  const next: DiffDriverEntry = { ...(acc.diff.get(name) ?? {}) };
  for (const { key, value } of sec.entries) applyDiffDriverEntry(next, key, value);
  acc.diff.set(name, next);
};

type FilterEntry = { clean?: string; smudge?: string; process?: string; required?: boolean };

const applyFilterEntry = (next: FilterEntry, key: string, value: string | null): void => {
  const lowered = key.toLowerCase();
  if (lowered === 'required') {
    const parsed = parseGitBoolean(value);
    if (parsed.ok) next.required = parsed.value;
    return;
  }
  // String-typed fields skip null (valueless key treated as absent).
  if (value === null) return;
  if (lowered === 'clean') next.clean = value;
  else if (lowered === 'smudge') next.smudge = value;
  else if (lowered === 'process') next.process = value;
};

const mergeFilterDriver = (
  acc: { filter?: Map<string, FilterEntry> },
  name: string,
  sec: IniSection,
): void => {
  acc.filter ??= new Map();
  const next: FilterEntry = { ...(acc.filter.get(name) ?? {}) };
  for (const { key, value } of sec.entries) {
    applyFilterEntry(next, key, value);
  }
  acc.filter.set(name, next);
};

const mergeExtensions = (
  acc: { extensions?: { partialClone?: string } },
  sec: IniSection,
): void => {
  for (const { key, value } of sec.entries) {
    // `partialClone` names the promisor remote of a partial clone.
    // String-typed field: skip null (valueless key treated as absent).
    if (key.toLowerCase() === 'partialclone' && value !== null) {
      acc.extensions = { ...acc.extensions, partialClone: value };
    }
  }
};

const mergeCommit = (
  acc: { commit?: { gpgSign?: boolean; cleanup?: SequencerCleanup } },
  sec: IniSection,
): void => {
  for (const { key, value } of sec.entries) {
    const lowered = key.toLowerCase();
    if (lowered === 'gpgsign') {
      const parsed = parseGitBoolean(value);
      if (parsed.ok) acc.commit = { ...acc.commit, gpgSign: parsed.value };
    }
    const mode = lowered === 'cleanup' ? sequencerCleanupMode(value) : undefined;
    if (mode !== undefined) acc.commit = { ...acc.commit, cleanup: mode };
  }
};

const mergeTag = (acc: { tag?: { gpgSign?: boolean } }, sec: IniSection): void => {
  for (const { key, value } of sec.entries) {
    if (key.toLowerCase() === 'gpgsign') {
      const parsed = parseGitBoolean(value);
      if (parsed.ok) acc.tag = { ...acc.tag, gpgSign: parsed.value };
    }
  }
};

type MutablePack = {
  writeReverseIndex?: boolean;
  useSparse?: boolean;
  window?: number;
  depth?: number;
  windowMemory?: number;
};

const PACK_WINDOW_KEY = 'window';
const PACK_DEPTH_KEY = 'depth';
const PACK_WINDOW_MEMORY_KEY = 'windowmemory';

type PackIntCheck = (value: string | null) => ReturnType<typeof parseGitInt>;

const checkPackCIntBound: PackIntCheck = (value) => {
  const parsed = parseGitInt(value);
  if (!parsed.ok) return parsed;
  if (parsed.value < GIT_C_INT_MIN || parsed.value > GIT_C_INT_MAX) {
    return { ok: false, reason: 'out of range' };
  }
  return parsed;
};

// git's own unsigned-long grammar: `git_parse_unsigned` refuses any `-`
// before parsing (strtoumax would wrap it) — a syntax refusal ('invalid
// unit'), not a magnitude one, so `-0` and `-1` alike refuse here although
// the signed grammar reads `-0` as zero. `parseGitInt` is given the
// unsigned-long ceiling (GIT_UINT64_MAX) instead of its own int64 default,
// so a magnitude between int64-max and uint64-max — refused for
// window/depth — reads as valid here.
const checkGitUnsignedLong: PackIntCheck = (value) =>
  value?.includes('-') === true
    ? { ok: false, reason: 'invalid unit' }
    : parseGitInt(value, GIT_UINT64_MAX);

/**
 * Which bound rule (if any) governs a `[pack]` key. `undefined` means the key
 * is not one of the three int-typed pack keys. Kept as two small checkers,
 * not one merged condition, so `window`/`depth`'s C-int bound and
 * `windowMemory`'s unsigned-long bound are each independently testable.
 */
const packIntChecker = (lowered: string): PackIntCheck | undefined => {
  if (lowered === PACK_WINDOW_KEY || lowered === PACK_DEPTH_KEY) return checkPackCIntBound;
  if (lowered === PACK_WINDOW_MEMORY_KEY) return checkGitUnsignedLong;
  return undefined;
};

/** The integer grammar a `[gc]` key is read with: git's `int` or `unsigned long`. */
export type GcNumberGrammar = 'int' | 'ulong';

const GC_NUMBER_CHECKS: Readonly<Record<GcNumberGrammar, PackIntCheck>> = {
  int: checkPackCIntBound,
  ulong: checkGitUnsignedLong,
};

/** One `[gc]` numeric entry git's `gc_config` refuses. */
export interface InvalidGcNumberEntry {
  readonly key: string;
  readonly source: string;
  readonly value: string;
  readonly reason: 'invalid unit' | 'out of range';
}

/**
 * Cold-path detection for git's `repo_config_get_int` / `_ulong` on a
 * subsectionless `[gc]` key: only the LAST entry is parsed, a valueless one
 * reading as the empty string. Returns `undefined` when the key is absent or
 * its last entry is valid. `readConfig` stays lenient (see `mergeGc`).
 */
export const findInvalidGcNumber = async (
  ctx: Context,
  key: string,
  grammar: GcNumberGrammar,
): Promise<InvalidGcNumberEntry | undefined> => {
  const entry = await findLastEntry(ctx, 'gc', key);
  if (entry === undefined) return undefined;
  const checked = GC_NUMBER_CHECKS[grammar](entry.value);
  if (checked.ok) return undefined;
  return { key: entry.key, source: entry.source, value: entry.value ?? '', reason: checked.reason };
};

/**
 * Refuse with `CONFIG_BAD_NUMERIC_VALUE` when a `[gc]` numeric key holds a
 * value git's grammar refuses — a refused value must never be silently read
 * back as absent-and-defaulted.
 */
export const assertValidGcNumberConfig = async (
  ctx: Context,
  key: string,
  grammar: GcNumberGrammar,
): Promise<void> => {
  const found = await findInvalidGcNumber(ctx, key, grammar);
  if (found !== undefined) {
    throw configBadNumericValue(found.key, found.source, found.value, found.reason);
  }
};

const applyPackBooleanEntry = (
  pack: MutablePack,
  field: 'writeReverseIndex' | 'useSparse',
  value: string | null,
): MutablePack | undefined => {
  const parsed = parseGitBoolean(value);
  return parsed.ok ? { ...pack, [field]: parsed.value } : undefined;
};

const applyPackIntEntry = (
  pack: MutablePack,
  field: 'window' | 'depth' | 'windowMemory',
  value: string | null,
  check: PackIntCheck,
): MutablePack | undefined => {
  const checked = check(value);
  return checked.ok ? { ...pack, [field]: checked.value } : undefined;
};

/**
 * Apply one `[pack]` entry. Returns the updated accumulator, or `undefined`
 * when the key is not recognised or its value fails validation — the same
 * shape `applyGcEntry` uses. `readConfig` stays total/lenient here: an
 * invalid `window`/`depth`/`windowMemory` merges as absent, and the eager
 * refusal lives in `assertValidPackIntConfig`.
 */
const applyPackEntry = (
  pack: MutablePack,
  lowered: string,
  value: string | null,
): MutablePack | undefined => {
  if (lowered === 'writereverseindex')
    return applyPackBooleanEntry(pack, 'writeReverseIndex', value);
  if (lowered === 'usesparse') return applyPackBooleanEntry(pack, 'useSparse', value);
  const check = packIntChecker(lowered);
  if (check === undefined) return undefined;
  const field =
    lowered === PACK_WINDOW_KEY ? 'window' : lowered === PACK_DEPTH_KEY ? 'depth' : 'windowMemory';
  return applyPackIntEntry(pack, field, value, check);
};

const mergePack = (acc: { pack?: MutablePack }, sec: IniSection): void => {
  for (const { key, value } of sec.entries) {
    const next = applyPackEntry(acc.pack ?? {}, key.toLowerCase(), value);
    if (next !== undefined) acc.pack = next;
  }
};

type MutableGc = {
  auto?: number;
  pruneExpire?: string;
  worktreePruneExpire?: string;
  cruftPacks?: boolean;
};

const applyGcAutoEntry = (gc: MutableGc, value: string | null): MutableGc | undefined => {
  const parsed = parseGitInt(value);
  if (!parsed.ok || parsed.value < GIT_C_INT_MIN || parsed.value > GIT_C_INT_MAX) return undefined;
  return { ...gc, auto: parsed.value };
};

/**
 * Apply one `[gc]` entry. Returns the updated accumulator, or `undefined`
 * when the key is not recognised or its value fails validation — the same
 * shape `applyCoreEntry` uses, so a malformed sibling never blocks a
 * well-formed key from being merged. `readConfig` stays total/lenient here —
 * the eager refusal for `gc.auto` lives in `assertValidGcNumberConfig`,
 * `gc.cruftPacks`'s in `assertValidBooleanConfig`, and `gc.pruneExpire`'s
 * grammar in `configExpiryCutoff`, mirroring `pack.writeReverseIndex`'s split
 * between a lenient merge and a separate refusal gate.
 */
const applyGcEntry = (
  gc: MutableGc,
  lowered: string,
  value: string | null,
): MutableGc | undefined => {
  if (lowered === 'auto') return applyGcAutoEntry(gc, value);
  if (lowered === 'pruneexpire') {
    // String-typed field: skip null (valueless key treated as absent).
    // Grammar validated downstream by configExpiryCutoff — readConfig stays lenient.
    return value === null ? undefined : { ...gc, pruneExpire: value };
  }
  if (lowered === 'worktreepruneexpire') {
    return value === null ? undefined : { ...gc, worktreePruneExpire: value };
  }
  if (lowered === 'cruftpacks') {
    const parsed = parseGitBoolean(value);
    return parsed.ok ? { ...gc, cruftPacks: parsed.value } : undefined;
  }
  return undefined;
};

const mergeGc = (acc: { gc?: MutableGc }, sec: IniSection): void => {
  for (const { key, value } of sec.entries) {
    const next = applyGcEntry(acc.gc ?? {}, key.toLowerCase(), value);
    if (next !== undefined) acc.gc = next;
  }
};

// `if-asked` is a third state beyond git's boolean values, checked ahead of the
// standard boolean parse. A refusal there leaves the field absent (`undefined`).
const parsePushGpgSign = (value: string | null): 'true' | 'false' | 'if-asked' | undefined => {
  if (value !== null && value.toLowerCase() === 'if-asked') return 'if-asked';
  const parsed = parseGitBoolean(value);
  return parsed.ok ? (parsed.value ? 'true' : 'false') : undefined;
};

// Lenient here: an unrecognized value (including wrong case) parses to `undefined` rather than
// throwing — the hard refusal on an invalid `push.default` is a push-time concern, not the parser's.
const parsePushDefault = (value: string | null): PushDefaultMode | undefined => {
  if (value === 'tracking') return 'upstream'; // deprecated alias
  if (
    value === 'nothing' ||
    value === 'current' ||
    value === 'upstream' ||
    value === 'simple' ||
    value === 'matching'
  ) {
    return value;
  }
  return undefined;
};

/** One invalid `push.default` entry returned by `findInvalidPushDefault`. */
export interface InvalidPushDefaultEntry {
  readonly key: string;
  readonly source: string;
  readonly line: number;
  readonly value: string;
}

/**
 * Cold-path detection: walk the cached `[push]` (subsectionless) tokens in
 * file order and return the FIRST `default` entry whose value is present
 * (non-null) and fails `parsePushDefault` — an unrecognized mode, wrong case
 * included. A valueless `default` is not an invalid-value error; it mirrors
 * `mergePush`, which treats it as absent. Returns `undefined` when every
 * `push.default` entry is either absent, valueless, or a recognized mode.
 * Runs ONLY on a command's refusal path (`push`), never during config assembly.
 */
export const findInvalidPushDefault = async (
  ctx: Context,
): Promise<InvalidPushDefaultEntry | undefined> => {
  const { tokens, source: path } = await readConfigEntry(ctx);
  for (const { line, value } of entriesIn(tokens, path, 'push', 'default')) {
    if (value === null || parsePushDefault(value) !== undefined) continue;
    return { key: 'push.default', source: path, line, value };
  }
  return undefined;
};

const mergePush = (
  acc: { push?: { gpgSign?: 'true' | 'false' | 'if-asked'; default?: PushDefaultMode } },
  sec: IniSection,
): void => {
  for (const { key, value } of sec.entries) {
    if (key.toLowerCase() === 'gpgsign') {
      const gpgSign = parsePushGpgSign(value);
      if (gpgSign !== undefined) acc.push = { ...acc.push, gpgSign };
    } else if (key.toLowerCase() === 'default') {
      const mode = parsePushDefault(value);
      if (mode !== undefined) acc.push = { ...acc.push, default: mode };
    }
  }
};

const isGpgFormat = (value: string): value is 'openpgp' | 'ssh' | 'x509' =>
  value === 'openpgp' || value === 'ssh' || value === 'x509';

const mergeGpg = (acc: { gpg?: MutableGpg }, sec: IniSection): void => {
  for (const { key, value } of sec.entries) {
    if (value === null) continue;
    const lowered = key.toLowerCase();
    if (lowered === 'format' && isGpgFormat(value)) {
      acc.gpg = { ...acc.gpg, format: value };
    } else if (lowered === 'program') {
      acc.gpg = { ...acc.gpg, program: value };
    }
  }
};

const mergeMailmap = (
  acc: { mailmap?: { file?: string; blob?: string } },
  sec: IniSection,
): void => {
  for (const { key, value } of sec.entries) {
    if (value === null) continue;
    const lowered = key.toLowerCase();
    if (lowered === 'file') acc.mailmap = { ...acc.mailmap, file: value };
    else if (lowered === 'blob') acc.mailmap = { ...acc.mailmap, blob: value };
  }
};

const mergeTrailer = (acc: { trailer?: MutableTrailer }, sec: IniSection): void => {
  for (const { key, value } of sec.entries) {
    if (value === null || key.toLowerCase() !== 'separators') continue;
    acc.trailer = { ...acc.trailer, separators: value };
  }
};

/** git reads these only with a value; `where`, `ifexists` and `ifmissing` count without one. */
const TRAILER_VALUED_KEYS: ReadonlySet<string> = new Set(['key', 'command', 'cmd']);
const TRAILER_PLACEMENT_KEYS: ReadonlySet<string> = new Set(['where', 'ifexists', 'ifmissing']);

const namesTrailerToken = (lowered: string, value: string | null): boolean =>
  TRAILER_PLACEMENT_KEYS.has(lowered) || (TRAILER_VALUED_KEYS.has(lowered) && value !== null);

/** A token met again in another ASCII case is the same token: it keeps its first spelling. */
const firstSpelling = (keys: ReadonlyMap<string, string | undefined>, token: string): string =>
  [...keys.keys()].find((name) => asciiLower(name) === asciiLower(token)) ?? token;

const mergeTrailerKey = (
  acc: { trailer?: MutableTrailer },
  token: string,
  sec: IniSection,
): void => {
  for (const { key, value } of sec.entries) {
    const lowered = key.toLowerCase();
    if (!namesTrailerToken(lowered, value)) continue;
    const keys = new Map(acc.trailer?.keys);
    const name = firstSpelling(keys, token);
    const canonical = lowered === 'key' ? (value ?? undefined) : keys.get(name);
    acc.trailer = { ...acc.trailer, keys: keys.set(name, canonical) };
  }
};

// `[gpg "ssh"]` is the only recognised `gpg.*` subsection; any other
// subsection name (not a real git config surface today) is a silent no-op.
const mergeGpgSsh = (acc: { gpg?: MutableGpg }, name: string, sec: IniSection): void => {
  if (name !== 'ssh') return;
  for (const { key, value } of sec.entries) {
    const field = GPG_SSH_FIELDS.get(key.toLowerCase());
    if (field === undefined || value === null) continue;
    acc.gpg = { ...acc.gpg, ssh: { ...acc.gpg?.ssh, [field]: value } };
  }
};

/** The `[core]` fields with no numeric size/count grammar: booleans, paths and
 *  strings. Split out of `finalizeCore` to keep each half under the
 *  cognitive-complexity ceiling. */
const finalizeCoreIdentityFields = (core: MutableCore): ParsedConfig['core'] => ({
  ...(core.bare !== undefined ? { bare: core.bare } : {}),
  ...(core.excludesFile !== undefined ? { excludesFile: core.excludesFile } : {}),
  ...(core.attributesFile !== undefined ? { attributesFile: core.attributesFile } : {}),
  ...(core.logAllRefUpdates !== undefined ? { logAllRefUpdates: core.logAllRefUpdates } : {}),
  ...(core.autoCrlf !== undefined ? { autoCrlf: core.autoCrlf } : {}),
  ...(core.eol !== undefined ? { eol: core.eol } : {}),
  ...(core.safeCrlf !== undefined ? { safeCrlf: core.safeCrlf } : {}),
  ...(core.hooksPath !== undefined ? { hooksPath: core.hooksPath } : {}),
  ...(core.notesRef !== undefined ? { notesRef: core.notesRef } : {}),
  ...(core.sparseCheckout !== undefined ? { sparseCheckout: core.sparseCheckout } : {}),
  ...(core.sparseCheckoutCone !== undefined ? { sparseCheckoutCone: core.sparseCheckoutCone } : {}),
  ...(core.ignoreCase !== undefined ? { ignoreCase: core.ignoreCase } : {}),
  ...(core.fileMode !== undefined ? { fileMode: core.fileMode } : {}),
  ...(core.untrackedCache !== undefined ? { untrackedCache: core.untrackedCache } : {}),
});

/** The `[core]` fields holding a free string that is no path. */
const finalizeCoreTextFields = (core: MutableCore): ParsedConfig['core'] => ({
  ...(core.sshCommand !== undefined ? { sshCommand: core.sshCommand } : {}),
  ...(core.commentString !== undefined ? { commentString: core.commentString } : {}),
});

/** The `[core]` fields that switch a work-tree behaviour on or off. */
const finalizeCoreCapabilityFields = (core: MutableCore): ParsedConfig['core'] => ({
  ...(core.symlinks !== undefined ? { symlinks: core.symlinks } : {}),
  ...(core.quotePath !== undefined ? { quotePath: core.quotePath } : {}),
  ...(core.trustCtime !== undefined ? { trustCtime: core.trustCtime } : {}),
  ...(core.checkStat !== undefined ? { checkStat: core.checkStat } : {}),
});

/** The `[core]` fields with a numeric size/count/limit grammar. Split out of
 *  `finalizeCore` to keep each half under the cognitive-complexity ceiling. */
const finalizeCoreSizeFields = (core: MutableCore): ParsedConfig['core'] => ({
  ...(core.looseCompression !== undefined ? { looseCompression: core.looseCompression } : {}),
  ...(core.maxTreeDepth !== undefined ? { maxTreeDepth: core.maxTreeDepth } : {}),
  ...(core.deltaBaseCacheLimit !== undefined
    ? { deltaBaseCacheLimit: core.deltaBaseCacheLimit }
    : {}),
  ...(core.packedGitWindowSize !== undefined
    ? { packedGitWindowSize: core.packedGitWindowSize }
    : {}),
  ...(core.packedGitLimit !== undefined ? { packedGitLimit: core.packedGitLimit } : {}),
  ...(core.bigFileThreshold !== undefined ? { bigFileThreshold: core.bigFileThreshold } : {}),
  ...(core.abbrev !== undefined ? { abbrev: core.abbrev } : {}),
});

/**
 * Finalize the `[core]` section: emit only the keys that were set, or
 * `undefined` when the section was never populated. `mergeCore` is the sole
 * writer of `acc.core` and always writes a defined value, so a defined `core`
 * always yields a non-empty object.
 */
const finalizeCore = (core: MutableCore | undefined): ParsedConfig['core'] => {
  if (core === undefined) return undefined;
  // looseCompressionFromLoose is transient (precedence flag) — not projected to ParsedConfig
  return {
    ...finalizeCoreIdentityFields(core),
    ...finalizeCoreTextFields(core),
    ...finalizeCoreCapabilityFields(core),
    ...finalizeCoreSizeFields(core),
  };
};

/** {@link ParsedConfig} with its top-level fields assignable, for `finalize` to fill in. */
type FinalizeOut = { -readonly [Field in keyof ParsedConfig]: ParsedConfig[Field] };

// Extracted to keep `finalize` under the cognitive-complexity ceiling.
const finalizeDriverMaps = (acc: MutableParsedConfig, out: FinalizeOut): void => {
  // Stryker disable next-line EqualityOperator,ConditionalExpression: equivalent — `acc.diff` is only ever assigned after a `Map.set`, so when defined its size is always >= 1; `> 0`, `>= 0` and a constant `true` never differ.
  if (acc.diff !== undefined && acc.diff.size > 0) out.diff = acc.diff;
  // Stryker disable next-line EqualityOperator,ConditionalExpression: equivalent — `acc.filter` is only ever assigned after a `Map.set`, so when defined its size is always >= 1; `> 0`, `>= 0` and a constant `true` never differ.
  if (acc.filter !== undefined && acc.filter.size > 0) out.filter = acc.filter;
};

/**
 * Finalize `[user]`: emit only when an identity (both name+email) or a
 * signingKey was set. A signingKey-only user does NOT count as an identity —
 * author/committer resolution still requires both name and email.
 */
const finalizeUser = (
  user: { name?: string; email?: string; signingKey?: string } | undefined,
): ParsedConfig['user'] => {
  if (user === undefined) return undefined;
  const hasIdentity = user.name !== undefined && user.email !== undefined;
  if (!hasIdentity && user.signingKey === undefined) return undefined;
  return {
    ...(user.name !== undefined ? { name: user.name } : {}),
    ...(user.email !== undefined ? { email: user.email } : {}),
    ...(user.signingKey !== undefined ? { signingKey: user.signingKey } : {}),
  };
};

// `mergeCommit`/`mergeTag`/`mergePack`/`mergePush`/`mergeGpg`/`mergeGpgSsh`
// only assign their bucket after observing a recognised key, so a defined
// value is always non-empty (same invariant as `extensions`). Extracted to
// keep `finalize` under the cognitive-complexity ceiling.
const finalizeScalarBuckets = (acc: MutableParsedConfig, out: FinalizeOut): void => {
  if (acc.commit !== undefined) out.commit = acc.commit;
  if (acc.tag !== undefined) out.tag = acc.tag;
  if (acc.pack !== undefined) out.pack = acc.pack;
  if (acc.gc !== undefined) out.gc = acc.gc;
  if (acc.push !== undefined) out.push = acc.push;
  if (acc.gpg !== undefined) out.gpg = acc.gpg;
  if (acc.mailmap !== undefined) out.mailmap = acc.mailmap;
  if (acc.trailer !== undefined) out.trailer = acc.trailer;
};

const finalize = (acc: MutableParsedConfig): ParsedConfig => {
  const out: FinalizeOut = {};
  const core = finalizeCore(acc.core);
  if (core !== undefined) out.core = core;
  const user = finalizeUser(acc.user);
  if (user !== undefined) out.user = user;
  // Stryker disable next-line EqualityOperator,ConditionalExpression: equivalent — `acc.remote` is only ever assigned after a `Map.set`, so when defined its size is always >= 1; `> 0`, `>= 0` and a constant `true` never differ.
  if (acc.remote !== undefined && acc.remote.size > 0) out.remote = acc.remote;
  if (acc.remotePushDefault !== undefined) out.remotePushDefault = acc.remotePushDefault;
  // `mergeExtensions` only assigns `acc.extensions` after observing a
  // `partialclone` key, so a defined value is always non-empty.
  if (acc.extensions !== undefined) out.extensions = acc.extensions;
  // Stryker disable next-line EqualityOperator,ConditionalExpression: equivalent — `acc.branch` is only ever assigned after a `Map.set`, so when defined its size is always >= 1; `> 0`, `>= 0` and a constant `true` never differ.
  if (acc.branch !== undefined && acc.branch.size > 0) out.branch = acc.branch;
  // Stryker disable next-line EqualityOperator,ConditionalExpression: equivalent — `acc.submodule` is only ever assigned after a `Map.set`, so when defined its size is always >= 1; `> 0`, `>= 0` and a constant `true` never differ.
  if (acc.submodule !== undefined && acc.submodule.size > 0) out.submodule = acc.submodule;
  // Stryker disable next-line EqualityOperator,ConditionalExpression: equivalent — `acc.merge` is only ever assigned after a `Map.set`, so when defined its size is always >= 1; `> 0`, `>= 0` and a constant `true` never differ.
  if (acc.merge !== undefined && acc.merge.size > 0) out.merge = acc.merge;
  finalizeDriverMaps(acc, out);
  finalizeScalarBuckets(acc, out);
  return out;
};

/** One invalid boolean entry returned by `findFirstInvalidBoolean` / `…InSection`. */
export interface InvalidBooleanEntry {
  readonly key: string;
  readonly source: string;
  readonly line: number;
  readonly value: string;
}

/**
 * The one token walk behind every invalid-boolean finder: file-order scan of the
 * cached tokens, returning the FIRST entry among `keys` whose value the target's
 * `accepts` predicate rejects. A valueless entry (git's internal NULL) is always
 * valid, so it is never reported. The qualified key is built exactly as
 * `findFirstValuelessEntry` builds it (section and key lower-cased, subsection
 * verbatim), unless the target pins a `fixedKey` (the tri-state singletons).
 */
interface BooleanWalkTarget {
  readonly section: string;
  /** Exact subsection to match; ignored when `anySubsection` is set. */
  readonly subsection?: string | undefined;
  /** Scan every subsection of `section` (the per-instance families). */
  readonly anySubsection?: boolean;
  /** Wildcard scans only: skip entries under a subsectionless header. */
  readonly requireSubsection?: boolean;
  readonly keys: ReadonlyArray<string>;
  readonly accepts: (value: string) => boolean;
  readonly fixedKey?: string;
}

const headerEntersTarget = (
  section: string,
  subsection: string | undefined,
  target: BooleanWalkTarget,
): boolean =>
  target.anySubsection === true
    ? section.toLowerCase() === target.section.toLowerCase()
    : matchesSection(section, subsection, target.section, target.subsection);

const entryValueRejected = (
  value: string | null,
  key: string,
  subsection: string | undefined,
  target: BooleanWalkTarget,
  keySet: ReadonlySet<string>,
): value is string => {
  if (value === null) return false;
  if (target.requireSubsection === true && subsection === undefined) return false;
  if (!keySet.has(key.toLowerCase())) return false;
  return !target.accepts(value);
};

const qualifiedBooleanKey = (
  key: string,
  subsection: string | undefined,
  target: BooleanWalkTarget,
): string => {
  if (target.fixedKey !== undefined) return target.fixedKey;
  const loweredSection = target.section.toLowerCase();
  const loweredKey = key.toLowerCase();
  return subsection === undefined
    ? `${loweredSection}.${loweredKey}`
    : `${loweredSection}.${subsection}.${loweredKey}`;
};

const findFirstRejectedBoolean = async (
  ctx: Context,
  target: BooleanWalkTarget,
): Promise<InvalidBooleanEntry | undefined> => {
  const { tokens, source } = await readConfigEntry(ctx);
  return firstRejectedInTokens(tokens, source, target);
};

/** `findFirstRejectedBoolean` over an arbitrary config file the cached local read does not cover. */
const findFirstRejectedBooleanAt = async (
  ctx: Context,
  path: string,
  target: BooleanWalkTarget,
): Promise<InvalidBooleanEntry | undefined> =>
  firstRejectedInTokens(tokenizeConfig(await readEscapedUtf8(ctx.fs, path), path), path, target);

const firstRejectedInTokens = (
  tokens: ReadonlyArray<ConfigToken>,
  path: string,
  target: BooleanWalkTarget,
): InvalidBooleanEntry | undefined => {
  const keySet = new Set(target.keys.map((k) => k.toLowerCase()));
  const enters = (header: ConfigHeaderToken): boolean =>
    headerEntersTarget(header.section, header.subsection, target);
  for (const { token, subsection } of sectionEntries(tokens, enters)) {
    const value = token.value;
    if (!entryValueRejected(value, token.key, subsection, target, keySet)) continue;
    return {
      key: qualifiedBooleanKey(token.key, subsection, target),
      source: path,
      line: token.startLine + 1,
      value,
    };
  }
  return undefined;
};

const acceptsGitBoolean = (value: string): boolean => parseGitBoolean(value).ok;

/**
 * Cold-path detection: the FIRST entry among `keys` under `[<section> "<subsection>"]`
 * whose value fails `parseGitBoolean`. Mirrors `findFirstInvalidCompression`'s shape.
 */
export const findFirstInvalidBoolean = async (
  ctx: Context,
  section: string,
  subsection: string | undefined,
  keys: ReadonlyArray<string>,
): Promise<InvalidBooleanEntry | undefined> =>
  findFirstRejectedBoolean(ctx, { section, subsection, keys, accepts: acceptsGitBoolean });

/**
 * Wildcard sibling of `findFirstInvalidBoolean`: scans every subsection of `section`
 * (mirrors `findFirstValuelessInSection`) rather than one exact subsection, for
 * per-instance families (`diff.<d>.*`, `filter.<d>.*`, `remote.<n>.*`, `submodule.<n>.*`).
 * `requireSubsection` skips subsectionless entries — git ignores `[diff] cachetextconv`,
 * `[filter] required` and `[submodule] active`, but refuses `[remote] promisor`, so each
 * family passes what its own git behaviour pins.
 */
export const findFirstInvalidBooleanInSection = async (
  ctx: Context,
  section: string,
  keys: ReadonlyArray<string>,
  { requireSubsection = false }: { readonly requireSubsection?: boolean } = {},
): Promise<InvalidBooleanEntry | undefined> =>
  findFirstRejectedBoolean(ctx, {
    section,
    anySubsection: true,
    requireSubsection,
    keys,
    accepts: acceptsGitBoolean,
  });

/** A remote config key registering its remote as a promisor: `promisor` set
 *  true, or any `partialclonefilter`. */
const registersPromisor = (key: string, value: string | null): boolean => {
  const lowered = key.toLowerCase();
  if (lowered === 'partialclonefilter') return true;
  if (lowered !== 'promisor') return false;
  const parsed = parseGitBoolean(value);
  return parsed.ok && parsed.value;
};

/** git's `promisor_remote_new` refuses a name starting with `/`. */
const isRegistrablePromisorName = (name: string): boolean => !name.startsWith('/');

/** The remote name of every entry registering a promisor, in config order, repeats kept. */
const registeringRemoteNames = (tokens: ReadonlyArray<ConfigToken>): ReadonlyArray<string> => {
  const names: string[] = [];
  for (const { token, subsection } of sectionEntries(tokens, anySubsectionOf('remote'))) {
    if (registersPromisor(token.key, token.value)) names.push(subsection ?? '');
  }
  return names;
};

const SLASH_LEADING_PROMISOR_WARNING =
  "readPromisorRemoteNames: promisor remote name cannot begin with '/'";

/** git's `promisor_remote_new` warning, once per attempt to register a `/`-leading name. */
const warnSlashLeadingNames = (ctx: Context, attempts: ReadonlyArray<string>): void => {
  for (const remote of attempts.filter((name) => !isRegistrablePromisorName(name))) {
    ctx.logger?.warn?.(SLASH_LEADING_PROMISOR_WARNING, { remote });
  }
};

/** Every promisor registration git attempts, in its order: each registering
 *  entry, then the remote `extensions.partialClone` names. */
const registrationAttempts = (
  tokens: ReadonlyArray<ConfigToken>,
  partialClone: string | undefined,
): ReadonlyArray<string> => {
  const registering = registeringRemoteNames(tokens);
  return partialClone === undefined ? registering : [...registering, partialClone];
};

const SLASH_LEADING_REMOTE_WARNING =
  "readRemoteConfig: config remote shorthand cannot begin with '/'";

/** One `remote.<name>.<key>` entry of git's remote table, its key lower-cased. */
export interface RemoteTableEntry {
  readonly remote: string;
  readonly key: string;
  readonly value: string | null;
}

/** Every `remote.<name>.<key>` entry, in config order; a subsectionless `[remote]` names none. */
const remoteTableEntries = (
  tokens: ReadonlyArray<ConfigToken>,
): ReadonlyArray<RemoteTableEntry> => {
  const entries: RemoteTableEntry[] = [];
  for (const { token, subsection: remote } of sectionEntries(tokens, anySubsectionOf('remote'))) {
    if (remote === undefined) continue;
    entries.push({ remote, key: token.key.toLowerCase(), value: token.value });
  }
  return entries;
};

/**
 * git's `handle_config` (remote.c) walk, each time a command builds its remote
 * table: one warning per entry of a `/`-leading remote — never registered —
 * and `check` on every other entry, in config order, so a check that throws
 * stops the walk where git dies and no later entry warns.
 */
export const walkRemoteTable = async (
  ctx: Context,
  check: (entry: RemoteTableEntry) => void,
): Promise<void> => {
  const { tokens } = await readConfigEntry(ctx);
  for (const entry of remoteTableEntries(tokens)) {
    if (!entry.remote.startsWith('/')) {
      check(entry);
      continue;
    }
    ctx.logger?.warn?.(SLASH_LEADING_REMOTE_WARNING, { remote: entry.remote, key: entry.key });
  }
};

/**
 * git's `promisor_remote_init` warnings: one per attempt to register a
 * `/`-leading name, logged where a command first consults its promisor remotes.
 */
export const warnSlashLeadingPromisorRemotes = async (ctx: Context): Promise<void> => {
  const { tokens, parsed } = await readConfigEntry(ctx);
  warnSlashLeadingNames(ctx, registrationAttempts(tokens, parsed.extensions?.partialClone));
};

/**
 * git's `promisor_remote_init`: every remote a `remote.<n>.promisor = true` or a
 * `remote.<n>.partialclonefilter` ever registers — a later `promisor = false` never
 * unregisters it, a subsectionless `[remote]` registers the name `""` — in config
 * order, with the one `extensions.partialClone` names moved to (or appended at) the
 * end, the order git tries them in. A `/`-leading name is never registered. Logs
 * nothing: `warnSlashLeadingPromisorRemotes` is the warning half.
 */
export const readRegistrablePromisorRemoteNames = async (
  ctx: Context,
): Promise<ReadonlyArray<string>> => {
  const { tokens, parsed } = await readConfigEntry(ctx);
  const partialClone = parsed.extensions?.partialClone;
  const names = new Set(registeringRemoteNames(tokens));
  if (partialClone !== undefined) {
    names.delete(partialClone);
    names.add(partialClone);
  }
  return [...names].filter(isRegistrablePromisorName);
};

/** `readRegistrablePromisorRemoteNames`, warning on each `/`-leading attempt as git does. */
export const readPromisorRemoteNames = async (ctx: Context): Promise<ReadonlyArray<string>> => {
  await warnSlashLeadingPromisorRemotes(ctx);
  return readRegistrablePromisorRemoteNames(ctx);
};

/** The `[remote*]` entry git's `promisor_remote_config` dies on. */
export type PromisorConfigRefusal =
  | { readonly kind: 'bad-boolean'; readonly entry: InvalidBooleanEntry }
  | { readonly kind: 'missing-value'; readonly entry: ValuelessEntry };

/** git reads `promisor` as a boolean, and a registrable remote's filter as a string. */
const promisorEntryRefusal = (
  token: ConfigEntryToken,
  remoteName: string,
  source: string,
): PromisorConfigRefusal | undefined => {
  const key = token.key.toLowerCase();
  const located = {
    key: remoteName === '' ? `remote.${key}` : `remote.${remoteName}.${key}`,
    source,
    line: token.startLine + 1,
  };
  if (key === 'promisor' && token.value !== null && !acceptsGitBoolean(token.value)) {
    return { kind: 'bad-boolean', entry: { ...located, value: token.value } };
  }
  const unregistered = !isRegistrablePromisorName(remoteName);
  if (key !== 'partialclonefilter' || token.value !== null || unregistered) return undefined;
  return { kind: 'missing-value', entry: located };
};

/**
 * git's `promisor_remote_config` walk: the FIRST `[remote*]` entry, in file
 * order, it dies on — a `promisor` its boolean grammar refuses, or a valueless
 * `partialclonefilter` under a remote it registers (a `/`-leading name is
 * never registered, so its filter is never read).
 */
export const findFirstPromisorConfigRefusal = async (
  ctx: Context,
): Promise<PromisorConfigRefusal | undefined> => {
  const { tokens, source } = await readConfigEntry(ctx);
  for (const { token, subsection } of sectionEntries(tokens, anySubsectionOf('remote'))) {
    const refusal = promisorEntryRefusal(token, subsection ?? '', source);
    if (refusal !== undefined) return refusal;
  }
  return undefined;
};

/**
 * `core.logAllRefUpdates`-specific finder: the key accepts a third literal,
 * `always`, beyond git's boolean grammar (mirrors `parseLogAllRefUpdates`'s own
 * tri-state check), so the plain boolean predicate would misreport it.
 */
export const findFirstInvalidLogAllRefUpdates = async (
  ctx: Context,
): Promise<InvalidBooleanEntry | undefined> =>
  findFirstRejectedBoolean(ctx, {
    section: 'core',
    keys: ['logallrefupdates'],
    accepts: (value) => parseLogAllRefUpdates(value) !== undefined,
    fixedKey: 'core.logallrefupdates',
  });

/** `core.autocrlf` accepts `input` beyond git's boolean grammar. */
export const findFirstInvalidAutoCrlf = async (
  ctx: Context,
): Promise<InvalidBooleanEntry | undefined> =>
  findFirstRejectedBoolean(ctx, {
    section: 'core',
    keys: ['autocrlf'],
    accepts: (value) => parseBooleanOrLiteral(value, 'input') !== undefined,
    fixedKey: 'core.autocrlf',
  });

/** `core.safecrlf` accepts `warn` beyond git's boolean grammar. */
export const findFirstInvalidSafeCrlf = async (
  ctx: Context,
): Promise<InvalidBooleanEntry | undefined> =>
  findFirstRejectedBoolean(ctx, {
    section: 'core',
    keys: ['safecrlf'],
    accepts: (value) => parseBooleanOrLiteral(value, 'warn') !== undefined,
    fixedKey: 'core.safecrlf',
  });

/**
 * `push.gpgSign`-specific finder: the key accepts a third literal, `if-asked`,
 * beyond git's boolean grammar (mirrors `parsePushGpgSign`'s own tri-state
 * check), so the plain boolean predicate would misreport it.
 */
export const findFirstInvalidPushGpgSign = async (
  ctx: Context,
): Promise<InvalidBooleanEntry | undefined> =>
  findFirstRejectedBoolean(ctx, {
    section: 'push',
    keys: ['gpgsign'],
    accepts: (value) => parsePushGpgSign(value) !== undefined,
    fixedKey: 'push.gpgsign',
  });

/** `branch.autoSetupMerge`'s literals, which git compares case-sensitively. */
const AUTO_SETUP_MERGE_LITERALS: ReadonlySet<string> = new Set(['always', 'inherit', 'simple']);

/**
 * `branch.autoSetupMerge`-specific finder: `git_default_config` takes three
 * exact literals before handing anything else to its boolean grammar, which
 * dies — on every command, `rev-parse` included. A `[branch "<name>"]`
 * subsection holds an unrelated per-branch variable.
 */
export const findFirstInvalidAutoSetupMerge = async (
  ctx: Context,
): Promise<InvalidBooleanEntry | undefined> =>
  findFirstRejectedBoolean(ctx, {
    section: 'branch',
    keys: ['autosetupmerge'],
    accepts: (value) => AUTO_SETUP_MERGE_LITERALS.has(value) || acceptsGitBoolean(value),
    fixedKey: 'branch.autosetupmerge',
  });

/**
 * `core.disambiguate`-specific finder: `git_default_config` dies `unknown hint
 * type` on a value naming none of the hint types — on every command. A
 * valueless entry is a separate refusal (`findFirstValuelessEntry`).
 */
export const findFirstInvalidDisambiguate = async (
  ctx: Context,
): Promise<InvalidBooleanEntry | undefined> =>
  findFirstRejectedBoolean(ctx, {
    section: 'core',
    keys: ['disambiguate'],
    accepts: (value) => parseDisambiguationHint(value) !== undefined,
    fixedKey: 'core.disambiguate',
  });

const CHECK_STAT_TARGET: BooleanWalkTarget = {
  section: 'core',
  keys: ['checkstat'],
  accepts: (value) => parseCheckStat(value) !== undefined,
  fixedKey: 'core.checkstat',
};

/**
 * `core.checkStat`-specific finder: `git_default_core_config` dies `invalid value`
 * on a value other than `default`/`minimal` (case-insensitive), on every command.
 * A valueless entry is a separate refusal (`findFirstValuelessEntry`).
 */
export const findFirstInvalidCheckStat = async (
  ctx: Context,
): Promise<InvalidBooleanEntry | undefined> => findFirstRejectedBoolean(ctx, CHECK_STAT_TARGET);

/** `findFirstInvalidCheckStat` over `config.worktree`, which the cached local read does not cover. */
export const findFirstInvalidCheckStatAt = async (
  ctx: Context,
  path: string,
): Promise<InvalidBooleanEntry | undefined> =>
  findFirstRejectedBooleanAt(ctx, path, CHECK_STAT_TARGET);

/** `findFirstInvalidBoolean` over `config.worktree`, which the cached local read does not cover. */
export const findFirstInvalidBooleanAt = async (
  ctx: Context,
  path: string,
  section: string,
  keys: ReadonlyArray<string>,
): Promise<InvalidBooleanEntry | undefined> =>
  findFirstRejectedBooleanAt(ctx, path, { section, keys, accepts: acceptsGitBoolean });

/** `branch.autoSetupRebase`'s literals, which git compares case-sensitively. */
const AUTO_SETUP_REBASE_LITERALS: ReadonlySet<string> = new Set([
  'never',
  'local',
  'remote',
  'always',
]);

/**
 * `branch.autoSetupRebase`-specific finder: `git_default_config` accepts only
 * its four exact literals and dies `malformed value` on any other value — on
 * every command, `rev-parse` included. A valueless entry is a separate refusal
 * (`findFirstValuelessEntry`).
 */
export const findFirstInvalidAutoSetupRebase = async (
  ctx: Context,
): Promise<InvalidBooleanEntry | undefined> =>
  findFirstRejectedBoolean(ctx, {
    section: 'branch',
    keys: ['autosetuprebase'],
    accepts: (value) => AUTO_SETUP_REBASE_LITERALS.has(value),
    fixedKey: 'branch.autosetuprebase',
  });

/**
 * `diff.<name>.binary`-specific finder: the key accepts a third literal,
 * `auto` (case-insensitive), beyond git's boolean grammar — git's userdiff
 * reads it with `parse_tristate` (mirrors `parseDiffBinary`'s own check).
 * `anySubsection` + `requireSubsection` scan every `[diff "<name>"]`
 * instance and skip a subsectionless `[diff] binary`, an unrelated
 * top-level key (whether to diff binary files at all), never this
 * per-driver tristate.
 */
export const findFirstInvalidDiffBinary = async (
  ctx: Context,
): Promise<InvalidBooleanEntry | undefined> =>
  findFirstRejectedBoolean(ctx, {
    section: 'diff',
    anySubsection: true,
    requireSubsection: true,
    keys: ['binary'],
    accepts: (value) => value.toLowerCase() === 'auto' || parseGitBoolean(value).ok,
  });

/** An int-typed entry git's `git_config_int` refuses; a valueless entry is `value: ''`, `reason: 'invalid unit'`. */
export interface InvalidIntEntry {
  readonly key: string;
  readonly source: string;
  readonly line: number;
  readonly value: string;
  readonly reason: 'invalid unit' | 'out of range';
}

/** The first refusal a diff config callback meets, by kind; every entry carries its 1-based line. */
export type DiffKeyRefusal =
  | { readonly kind: 'boolean'; readonly entry: InvalidBooleanEntry }
  | { readonly kind: 'numeric'; readonly entry: InvalidIntEntry }
  | { readonly kind: 'valueless'; readonly entry: ValuelessEntry }
  | { readonly kind: 'unknown'; readonly entry: InvalidBooleanEntry }
  | { readonly kind: 'enum'; readonly entry: InvalidBooleanEntry };

const acceptsRenameDetection = (value: string): boolean =>
  parseRenameDetection(value) !== undefined;

/** `diff.renames`: git parses every entry through `git_config_rename`, so the first bad one dies. */
export const findFirstInvalidRenames = async (
  ctx: Context,
): Promise<DiffKeyRefusal | undefined> => {
  const entry = await findFirstRejectedBoolean(ctx, {
    section: 'diff',
    keys: ['renames'],
    accepts: acceptsRenameDetection,
    fixedKey: 'diff.renames',
  });
  return entry === undefined ? undefined : { kind: 'boolean', entry };
};

/** git parses every entry of a `[diff]` boolean, so the first one its grammar refuses dies. */
const findFirstInvalidDiffBoolean = async (
  ctx: Context,
  keys: ReadonlyArray<string>,
): Promise<DiffKeyRefusal | undefined> => {
  const entry = await findFirstRejectedBoolean(ctx, {
    section: 'diff',
    keys,
    accepts: acceptsGitBoolean,
  });
  return entry === undefined ? undefined : { kind: 'boolean', entry };
};

/** Both spellings name one variable; the refusal names the one the file uses. */
export const findFirstInvalidSuppressBlankEmpty = (
  ctx: Context,
): Promise<DiffKeyRefusal | undefined> =>
  findFirstInvalidDiffBoolean(ctx, ['suppressblankempty', 'suppress-blank-empty']);

export const findFirstInvalidIndentHeuristic = (
  ctx: Context,
): Promise<DiffKeyRefusal | undefined> => findFirstInvalidDiffBoolean(ctx, ['indentheuristic']);

const intRefusalOf = (
  token: ConfigEntryToken,
  source: string,
  key: string,
): InvalidIntEntry | undefined => {
  const reason = cIntRefusal(token.value);
  if (reason === undefined) return undefined;
  return { key, source, line: token.startLine + 1, value: token.value ?? '', reason };
};

const firstRejectedIntInTokens = (
  tokens: ReadonlyArray<ConfigToken>,
  source: string,
  section: string,
  key: string,
  fixedKey: string,
): InvalidIntEntry | undefined => {
  for (const { token } of sectionEntries(tokens, exactSection(section))) {
    if (token.key.toLowerCase() !== key) continue;
    const refusal = intRefusalOf(token, source, fixedKey);
    if (refusal !== undefined) return refusal;
  }
  return undefined;
};

/** `diff.renamelimit`: `git_config_int` on every entry, so the first malformed one dies. */
export const findFirstInvalidRenameLimit = async (
  ctx: Context,
): Promise<DiffKeyRefusal | undefined> => {
  const { tokens, source } = await readConfigEntry(ctx);
  const entry = firstRejectedIntInTokens(tokens, source, 'diff', 'renamelimit', 'diff.renamelimit');
  return entry === undefined ? undefined : { kind: 'numeric', entry };
};

const firstValuelessOrRejected = (
  tokens: ReadonlyArray<ConfigToken>,
  source: string,
  key: string,
  accepts: (value: string) => boolean,
  kind: 'unknown' | 'enum',
): DiffKeyRefusal | undefined => {
  const fixedKey = `diff.${key}`;
  for (const { token } of sectionEntries(tokens, exactSection('diff'))) {
    if (token.key.toLowerCase() !== key) continue;
    const line = token.startLine + 1;
    if (token.value === null) return { kind: 'valueless', entry: { key: fixedKey, source, line } };
    if (!accepts(token.value)) {
      return { kind, entry: { key: fixedKey, source, line, value: token.value } };
    }
  }
  return undefined;
};

/** `diff.algorithm`: git refuses a valueless entry and any value outside its four algorithms. */
export const findFirstInvalidDiffAlgorithm = async (
  ctx: Context,
): Promise<DiffKeyRefusal | undefined> => {
  const { tokens, source } = await readConfigEntry(ctx);
  return firstValuelessOrRejected(
    tokens,
    source,
    'algorithm',
    (value) => diffAlgorithmValue(value) !== undefined,
    'unknown',
  );
};

/** `diff.ignoreSubmodules`: git refuses a valueless entry and any value but the four exact modes. */
export const findFirstInvalidIgnoreSubmodules = async (
  ctx: Context,
): Promise<DiffKeyRefusal | undefined> => {
  const { tokens, source } = await readConfigEntry(ctx);
  return firstValuelessOrRejected(
    tokens,
    source,
    'ignoresubmodules',
    (value) => parseSubmoduleIgnore(value) !== undefined,
    'enum',
  );
};

const STATUS_WALK_SECTIONS: ReadonlySet<string> = new Set(['status', 'diff']);
/** git's "unset" sentinel for the rename limit slot: an explicit value equal to it leaves the slot open. */
const RENAME_LIMIT_UNSET = -1;

const statusWalkSection = (header: ConfigHeaderToken): string | undefined => {
  const section = header.section.toLowerCase();
  return header.subsection === undefined && STATUS_WALK_SECTIONS.has(section) ? section : undefined;
};

/**
 * git's two status rename slots as its config walk settles them: the rename detection mode,
 * and the last limit value written (the unset sentinel reopens the slot).
 */
export interface StatusRenameSlots {
  readonly renames?: RenameDetection;
  readonly limit?: number;
}

/** The walk's outcome: the first refusal it met, or the settled slots. */
export type StatusRenameWalk =
  | { readonly refusal: DiffKeyRefusal }
  | { readonly refusal?: undefined; readonly slots: StatusRenameSlots };

const isLimitOpen = ({ limit }: StatusRenameSlots): boolean =>
  limit === undefined || limit === RENAME_LIMIT_UNSET;

const renamesStep = (
  token: ConfigEntryToken,
  source: string,
  key: string,
  slots: StatusRenameSlots,
): StatusRenameWalk => {
  const renames = parseRenameDetection(token.value);
  if (renames !== undefined) return { slots: { ...slots, renames } };
  // Stryker disable next-line StringLiteral: equivalent — a valueless status.renames parses as 'renames', so this refusal only sees a string value.
  const entry = { key, source, line: token.startLine + 1, value: token.value ?? '' };
  return { refusal: { kind: 'boolean', entry } };
};

const limitStep = (
  token: ConfigEntryToken,
  source: string,
  key: string,
  slots: StatusRenameSlots,
): StatusRenameWalk => {
  const parsed = cIntOf(token.value);
  if (parsed.ok) return { slots: { ...slots, limit: parsed.value } };
  const entry = { key, source, line: token.startLine + 1, value: token.value ?? '' };
  return { refusal: { kind: 'numeric', entry: { ...entry, reason: parsed.reason } } };
};

const statusStep = (
  section: string,
  token: ConfigEntryToken,
  source: string,
  slots: StatusRenameSlots,
): StatusRenameWalk => {
  const name = token.key.toLowerCase();
  const key = `${section}.${name}`;
  if (name === 'renames' && (section === 'status' || slots.renames === undefined)) {
    return renamesStep(token, source, key, slots);
  }
  if (name === 'renamelimit' && (section === 'status' || isLimitOpen(slots))) {
    return limitStep(token, source, key, slots);
  }
  return { slots };
};

/**
 * git's status config walk: `status.*` and `diff.*` in file order, where a `status.*` entry
 * always writes its slot and a `diff.*` entry writes only while the slot is unset. Stops at
 * the first entry it cannot parse.
 */
export const walkStatusRenameSlots = async (ctx: Context): Promise<StatusRenameWalk> => {
  const { tokens, source } = await readConfigEntry(ctx);
  let walk: StatusRenameWalk = { slots: {} };
  let section: string | undefined;
  for (const token of tokens) {
    if (token.kind === 'header') {
      section = statusWalkSection(token);
      continue;
    }
    if (section === undefined || token.kind !== 'entry') continue;
    walk = statusStep(section, token, source, walk.slots);
    if (walk.refusal !== undefined) return walk;
  }
  return walk;
};

export const findFirstStatusRenameRefusal = async (
  ctx: Context,
): Promise<DiffKeyRefusal | undefined> => (await walkStatusRenameSlots(ctx)).refusal;
