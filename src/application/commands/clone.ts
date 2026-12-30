import { notADirectory, unsupportedOperation } from '../../domain/error.js';
import { remoteAdvertisesNoRefs, targetDirectoryNotEmpty } from '../../domain/index.js';
import { configFor } from '../../domain/objects/hash-config.js';
import type { ObjectId, RefName } from '../../domain/objects/index.js';
import { zeroOid } from '../../domain/objects/index.js';
import type { FilePath } from '../../domain/objects/object-id.js';
import type { Advertisement } from '../../domain/protocol/index.js';
import {
  formatObjectFilter,
  isSupportedObjectFormat,
  parseObjectFilter,
  remoteFilterUnsupported,
  unsupportedObjectFormat,
} from '../../domain/protocol/index.js';
import { cloneFrom } from '../../domain/reflog/reflog-messages.js';
import { isSafeRefName } from '../../domain/refs/ref-validation.js';
import type { Context } from '../../ports/context.js';
import { deriveContext } from '../primitives/derive-context.js';
import { fetchPack } from '../primitives/fetch-pack.js';
import { statOrUnreachable } from '../primitives/internal/gitlink-head.js';
import { assertRefTargetValid } from '../primitives/internal/ref-target.js';
import { getRefStore, type ReflogAppend, type RefUpdate } from '../primitives/ref-store.js';
import { updateShallow } from '../primitives/shallow-file.js';
import { updateConfigEntries } from '../primitives/update-config.js';
import { bootstrapRepository } from './internal/bootstrap.js';
import { negotiateDiscovery, negotiatePackBytes } from './internal/fetch-negotiation.js';
import { gitDirUndo } from './internal/git-dir-undo.js';
import { type GitServiceSession, openGitSession } from './internal/git-service-session.js';
import { anonymizeRemoteUrl } from './internal/remote-url.js';
import {
  advertisesFilter,
  selectFetchCapabilities,
  uniqueRefOids,
} from './internal/upload-pack-client.js';

const CLONE_DISCOVER_OP = 'clone:discover';
const CLONE_WRITE_OBJECTS_OP = 'clone:write-objects';

export interface CloneOptions {
  readonly url: string;
  readonly bare?: boolean;
  readonly initialBranch?: string;
  /**
   * Shallow clone depth. When set, sends `deepen N` and persists the
   * resulting shallow boundaries to `.git/shallow`.
   */
  readonly depth?: number;
  /**
   * Partial-clone object filter (`blob:none`, `blob:limit=<n>`, `tree:<n>`).
   * When set, the server omits the filtered objects, a promisor remote is
   * recorded in `.git/config`, and omitted objects are lazy-fetched on read.
   */
  readonly filter?: string;
}

export interface CloneResult {
  readonly path: FilePath;
  readonly head: RefName | undefined;
  readonly fetchedRefs: ReadonlyArray<{ readonly name: RefName; readonly id: ObjectId }>;
  /**
   * The object format the destination ADOPTED from the peer — git has no
   * `clone --object-format`, so this is learned from the advertisement rather
   * than chosen. Reported because a caller cannot otherwise know it without
   * re-reading the new repository's config, and because deriving it from a
   * fetched oid's width would be inferring the algorithm from data rather
   * than from a declaration.
   */
  readonly objectFormat: 'sha1' | 'sha256';
}

/**
 * Clone a remote repository into `ctx.layout.workDir`.
 *
 * The SSRF URL guard is applied by the transport wrapper `openRepository`
 * installs (`wrapTransportValidator`, from `config.dnsResolver` /
 * `allowInsecure` / `allowPrivateNetworks`), not by `clone` itself — a blocked
 * URL is refused on the first transport request. Bootstraps a `.git` skeleton,
 * discovers refs via smart-HTTP v1, fetches the pack, writes it under
 * `.git/objects/pack/`, propagates remote refs into the local layout
 * (HEAD-tracked branch under `refs/heads/<branch>`, all branches under
 * `refs/remotes/origin/<branch>`, tags under `refs/tags/<tag>`), and
 * points `HEAD` at the remote's HEAD line.
 *
 * Working-tree materialization is out of scope here.
 *
 * Throws `TARGET_DIRECTORY_NOT_EMPTY`, before anything is requested, if `gitDir` already holds
 * anything, a repository or not, and `REMOTE_ADVERTISES_NO_REFS` when discovery returns no refs.
 */
export const clone = async (ctx: Context, opts: CloneOptions): Promise<CloneResult> => {
  // No config gate here, deliberately. Canonical git refuses a clone on an
  // invalid `core.maxTreeDepth` only when the SOURCE repository carries it —
  // that refusal comes from the process serving a local-path clone, which
  // reads its own config at startup. Git never reads the DESTINATION's config
  // (an occupied destination fails with "already exists" first) and never
  // reads the ambient repository it happens to be standing in. This clone is
  // client-only and reaches its source through a transport, so it has no
  // analogue for the source-side read; a destination-side gate would refuse
  // where git succeeds.
  await assertGitDirFree(ctx);
  if (opts.url === '') throw remoteAdvertisesNoRefs();
  // Validate the filter spec up front — a bad `--filter` fails fast, before
  // any filesystem mutation or network round-trip. `formatObjectFilter`
  // canonicalises it for both the wire request and the persisted config.
  const filterSpec =
    opts.filter !== undefined ? formatObjectFilter(parseObjectFilter(opts.filter)) : undefined;
  const undo = await gitDirUndo(ctx);
  ctx.progress.start(CLONE_DISCOVER_OP);
  try {
    return await fetchAndPropagate(ctx, opts, filterSpec);
  } catch (err) {
    // Bootstrap (now run mid-negotiation, once the peer's format is known)
    // rolls itself back on its own error path; this mirrors the semantics
    // for failures past that point. Only what this call made is taken back.
    await undo().catch(() => undefined);
    throw err;
  } finally {
    ctx.progress.end(CLONE_DISCOVER_OP);
  }
};

/** git clones into a git directory that is missing or empty, and asks no other what it holds. */
const assertGitDirFree = async (ctx: Context): Promise<void> => {
  const { gitDir, workDir } = ctx.layout;
  const standing = await statOrUnreachable(ctx, gitDir);
  if (standing === undefined) return;
  if (!standing.isDirectory) throw notADirectory(gitDir as FilePath);
  if ((await ctx.fs.readdir(gitDir)).length === 0) return;
  // A bare clone's target IS the gitDir — there is no work tree to name.
  throw targetDirectoryNotEmpty((workDir ?? gitDir) as FilePath);
};

const fetchAndPropagate = async (
  ctx: Context,
  opts: CloneOptions,
  filterSpec: string | undefined,
): Promise<CloneResult> => {
  const session = openGitSession(ctx, opts.url, 'git-upload-pack');
  try {
    return await negotiateAndWritePack(ctx, opts, filterSpec, session);
  } finally {
    await session.close();
  }
};

/**
 * Adopt the peer's declared object-format for this clone. git has no `clone
 * --object-format` to negotiate one — the destination format is whatever the
 * source advertises — so this is the one call site that ADOPTS rather than
 * refuses (`fetch`/`push` keep refusing via `assertPeerAlgorithm`).
 *
 * Derived exactly once, immediately after discovery. Every subsequent call in
 * this module MUST thread the returned context, never the one `clone` was
 * invoked with: `readConfig` and the pack registry memoize per-`Context`
 * identity, so mixing the two after this point reproduces the known
 * spread-context `OBJECT_NOT_FOUND` hazard.
 *
 * `deriveContext` keeps the session across this hash-algorithm change: a
 * clone target is a repository nothing has read from yet, so no oid-keyed
 * cache holds an entry at this point for the wrong algorithm to poison —
 * see `clone.test.ts`'s assertion of exactly that.
 */
const adoptPeerAlgorithm = (ctx: Context, peer: string): Context => {
  const local = ctx.hash.algorithm;
  if (peer === local) return ctx;
  // Three distinct conditions, three distinct refusals. Collapsing them tells
  // a caller the SERVER's format is unsupported when the real problem may be
  // their own adapter.
  if (!isSupportedObjectFormat(peer)) throw unsupportedObjectFormat(peer);
  const adopted = ctx.hash.withAlgorithm?.(peer);
  if (adopted === undefined) {
    throw unsupportedOperation(
      'clone',
      `the supplied hash service cannot switch to the peer's declared algorithm ${peer}`,
    );
  }
  return deriveContext(
    ctx,
    { hash: adopted, hashConfig: configFor(adopted.algorithm) },
    { keepSessionAcrossHashChange: true },
  );
};

const negotiateAndWritePack = async (
  ctx: Context,
  opts: CloneOptions,
  filterSpec: string | undefined,
  session: GitServiceSession,
): Promise<CloneResult> => {
  const discovery = await negotiateDiscovery(ctx, session);
  const cloneCtx = adoptPeerAlgorithm(ctx, discovery.objectFormat);
  const bootstrap = await bootstrapRepository(cloneCtx, {
    initialBranch: opts.initialBranch ?? 'main',
    bare: opts.bare ?? false,
    objectFormat: cloneCtx.hash.algorithm,
  });
  const advertisement = discovery.advertisement;
  if (advertisement.refs.length === 0) throw remoteAdvertisesNoRefs();
  // A filtered clone needs the server to advertise the `filter` capability;
  // fail before the pack POST when it does not.
  if (filterSpec !== undefined && !advertisesFilter(advertisement.capabilities)) {
    throw remoteFilterUnsupported();
  }
  const capabilities = selectFetchCapabilities(
    advertisement.capabilities,
    cloneCtx.hashConfig.algorithm,
  );
  const wants = uniqueRefOids(advertisement.refs);
  const packResult = await fetchPack(
    cloneCtx,
    (c, req) => negotiatePackBytes(c, session, discovery.version, req),
    {
      wants,
      haves: [],
      capabilities,
      progressOp: CLONE_WRITE_OBJECTS_OP,
      // Stryker disable next-line ConditionalExpression: equivalent — always-true ternary spreads `{ depth: opts.depth }`; `fetchPack` gates on `input.depth !== undefined`, so `depth: undefined` and the empty spread produce identical request bodies.
      ...(opts.depth !== undefined ? { depth: opts.depth } : {}),
      // A filtered clone sends the `filter` line and marks the pack promisor.
      ...(filterSpec !== undefined ? { filter: filterSpec, promisor: true } : {}),
    },
  );
  // Stryker disable next-line EqualityOperator,ConditionalExpression: equivalent — with `shallow.length === 0`, `updateShallow` receives two empty arrays and short-circuits to `deleteIfPresent` on a freshly bootstrapped `.git` (no shallow file exists), so `>= 0`/always-true are indistinguishable from `> 0`. The killable `< 0`/always-false half is covered by the depth:1 shallow-success test.
  if (packResult.shallow.length > 0) {
    // Clone never sees `unshallow` (the local repo is empty until now), but
    // updateShallow handles a populated `unshallow` correctly — pass the
    // packResult array verbatim instead of dropping it.
    await updateShallow(cloneCtx, {
      shallow: packResult.shallow,
      unshallow: packResult.unshallow,
    });
  }
  const reflogUrl = anonymizeRemoteUrl(opts.url);
  const fetchedRefs = await writeFetchedRefs(cloneCtx, advertisement, reflogUrl);
  const head = await applyRemoteHead(cloneCtx, advertisement, reflogUrl);
  await writeCloneConfig(cloneCtx, opts.url, headTrackedBranch(advertisement), filterSpec);
  return { path: bootstrap.gitDir, head, fetchedRefs, objectFormat: cloneCtx.hashConfig.algorithm };
};

/**
 * Persist the clone's config, mirroring stock git:
 *
 *  - `[remote "origin"]` url + default fetch refspec — written for EVERY clone
 *    (without it, `fetch`/`pull` after a normal clone would have no remote URL).
 *  - `[branch "<head>"]` remote/merge upstream — written for non-detached clones
 *    (a detached clone has no head branch to track).
 *  - partial-clone extras (`repositoryformatversion = 1`, promisor, filter,
 *    `extensions.partialClone`) layered on top when a filter was applied.
 */
const writeCloneConfig = async (
  ctx: Context,
  url: string,
  headBranch: string | undefined,
  filterSpec: string | undefined,
): Promise<void> => {
  await updateConfigEntries(ctx, [
    { section: 'remote', subsection: 'origin', key: 'url', value: url },
    {
      section: 'remote',
      subsection: 'origin',
      key: 'fetch',
      value: '+refs/heads/*:refs/remotes/origin/*',
    },
    ...(headBranch !== undefined
      ? [
          { section: 'branch', subsection: headBranch, key: 'remote', value: 'origin' },
          {
            section: 'branch',
            subsection: headBranch,
            key: 'merge',
            value: `refs/heads/${headBranch}`,
          },
        ]
      : []),
    ...(filterSpec !== undefined
      ? [
          { section: 'core', key: 'repositoryformatversion', value: '1' },
          { section: 'remote', subsection: 'origin', key: 'promisor', value: 'true' },
          { section: 'remote', subsection: 'origin', key: 'partialclonefilter', value: filterSpec },
          { section: 'extensions', key: 'partialClone', value: 'origin' },
        ]
      : []),
  ]);
};

/** Where a clone keeps an advertised ref; a namespace outside branches and tags has no place. */
const importedNameOf = (advertised: string): RefName | undefined => {
  if (advertised.startsWith('refs/heads/')) {
    return `refs/remotes/origin/${advertised.slice('refs/heads/'.length)}` as RefName;
  }
  return advertised.startsWith('refs/tags/') ? (advertised as RefName) : undefined;
};

interface WrittenRef {
  readonly name: RefName;
  readonly id: ObjectId;
}

/** The advertised refs a clone keeps, under the names it gives them. */
const importedRefs = (ctx: Context, advertisement: Advertisement): ReadonlyArray<WrittenRef> =>
  advertisement.refs
    .filter(({ name }) => name !== 'HEAD' && isSafeRefName(name))
    .flatMap(({ name, id }) => {
      const imported = importedNameOf(name);
      if (imported !== undefined) return [{ name: imported, id }];
      // Other namespaces (refs/notes/*, refs/pull/*, …) are skipped per the
      // ref-layout policy in design
      ctx.logger?.debug?.('clone: skipping unsupported ref namespace', { name });
      return [];
    });

/**
 * Writes the branch `HEAD` is on, then every remote-tracking ref and tag as one
 * import, so that a name without a path goes to `packed-refs`, as git's clone does.
 */
const writeFetchedRefs = async (
  ctx: Context,
  advertisement: Advertisement,
  reflogUrl: string,
): Promise<ReadonlyArray<WrittenRef>> => {
  const kept = importedRefs(ctx, advertisement);
  const imports: RefUpdate[] = [];
  for (const { name, id } of kept) imports.push(await importOf(ctx, name, id, reflogUrl));
  const head = await writeHeadBranch(ctx, advertisement, reflogUrl);
  await getRefStore(ctx).applyRefUpdates(imports);
  const tracking = head && importedNameOf(head.name);
  return kept.flatMap((ref) => (head && ref.name === tracking ? [ref, head] : [ref]));
};

const writeHeadBranch = async (
  ctx: Context,
  advertisement: Advertisement,
  reflogUrl: string,
): Promise<WrittenRef | undefined> => {
  const branch = headTrackedBranch(advertisement);
  if (branch === undefined) return undefined;
  const name = `refs/heads/${branch}` as RefName;
  const tip = advertisement.refs.find((ref) => ref.name === name);
  if (tip === undefined || !isSafeRefName(name)) return undefined;
  await writeRef(ctx, name, tip.id, reflogUrl);
  return { name, id: tip.id };
};

/** A fetched ref on its way into the new repository, its target verified. */
const importOf = async (
  ctx: Context,
  name: RefName,
  id: ObjectId,
  reflogUrl: string,
): Promise<RefUpdate> => {
  await assertRefTargetValid(ctx, name, id);
  return { kind: 'import', name, id, reflog: clonedRefLog(ctx, id, reflogUrl) };
};

/** The initial log entry of a ref a clone creates. */
const clonedRefLog = (ctx: Context, id: ObjectId, reflogUrl: string): ReflogAppend => ({
  oldId: zeroOid(ctx.hashConfig),
  newId: id,
  message: cloneFrom(reflogUrl),
});

const HEAD = 'HEAD' as RefName;

/**
 * Write a ref file and record its creation in the reflog. `recordRefUpdate`
 * (invoked internally by `applyRefUpdates`) self-gates: only default-loggable
 * refs (heads, remotes) actually log; tags are skipped under the default
 * config.
 */
const writeRef = async (
  ctx: Context,
  name: RefName,
  id: ObjectId,
  reflogUrl: string,
): Promise<void> => {
  await assertRefTargetValid(ctx, name, id);
  await getRefStore(ctx).applyRefUpdates([
    { kind: 'set', name, id, reflog: clonedRefLog(ctx, id, reflogUrl) },
  ]);
};

const headTrackedBranch = (ad: Advertisement): string | undefined => {
  const symref = ad.capabilities.find((c) => c.startsWith('symref=HEAD:refs/heads/'));
  if (symref === undefined) return undefined;
  return symref.slice('symref=HEAD:refs/heads/'.length);
};

/** `.git/logs/HEAD`'s initial entry — only when the advertisement carries HEAD's oid. */
const clonedHeadReflog = (
  ctx: Context,
  headOid: ObjectId | undefined,
  reflogUrl: string,
): ReflogAppend | undefined =>
  headOid === undefined ? undefined : clonedRefLog(ctx, headOid, reflogUrl);

const applyRemoteHead = async (
  ctx: Context,
  advertisement: Advertisement,
  reflogUrl: string,
): Promise<RefName | undefined> => {
  const branch = headTrackedBranch(advertisement);
  // `advertisement.head` carries HEAD's oid in both the symref and the
  // detached case; it is the newId for the `.git/logs/HEAD` initial entry.
  const reflog = clonedHeadReflog(ctx, advertisement.head?.id, reflogUrl);
  if (branch !== undefined) {
    const ref = `refs/heads/${branch}` as RefName;
    await getRefStore(ctx).applyRefUpdates([
      { kind: 'setSymbolic', name: HEAD, target: ref, ...(reflog !== undefined ? { reflog } : {}) },
    ]);
    return ref;
  }
  // Detached HEAD — write the HEAD oid directly. The advertisement carries it
  // via head.id even when symref is missing (e.g., for a server that does not
  // expose the symref capability).
  if (advertisement.head !== undefined) {
    await assertRefTargetValid(ctx, HEAD, advertisement.head.id);
    await getRefStore(ctx).applyRefUpdates([
      {
        kind: 'set',
        name: HEAD,
        id: advertisement.head.id,
        ...(reflog !== undefined ? { reflog } : {}),
      },
    ]);
    return undefined;
  }
  return undefined;
};
