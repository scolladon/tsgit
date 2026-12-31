/**
 * `remote` porcelain — CRUD over `[remote "<name>"]` blocks in `.git/config`
 * plus the tracking refs they own, exposed as the `repo.remote.*`
 * nested namespace (`list` / `add` / `remove` / `rename` / `setUrl` / `show`).
 * Each verb is a Context-aware function; the namespace binder lives in
 * `internal/remote-namespace.ts`.
 *
 * Design: `docs/design/phase-20-8-crud-porcelain-nested-namespace.md`.
 */
import type { ConfigScope } from '../../domain/commands/config-key.js';
import { invalidOption, remoteExists, remoteNotConfigured } from '../../domain/commands/error.js';
import type { TsgitError } from '../../domain/error.js';
import { type ObjectId, type RefName, zeroOid } from '../../domain/objects/object-id.js';
import { REMOTE_REMOVE_REFLOG } from '../../domain/reflog/reflog-messages.js';
import { invalidRef, refUpdateConflict } from '../../domain/refs/error.js';
import { compareRefNames } from '../../domain/refs/ref-name-order.js';
import type { Context } from '../../ports/context.js';
import type { ParsedConfig } from '../primitives/config-read.js';
import { readConfig } from '../primitives/config-read.js';
import { getAllConfigValues } from '../primitives/config-scoped-read.js';
import { enumerateRefs } from '../primitives/enumerate-refs.js';
import { transactionLogging } from '../primitives/internal/ref-transaction-logging.js';
import { looseFileOf, resolveWriteChain } from '../primitives/internal/ref-write-chain.js';
import { assertAcceptedRepository } from '../primitives/internal/repo-state.js';
import { getRefStore, type RefUpdate } from '../primitives/ref-store.js';
import { type ConfigOperation, updateConfigOperations } from '../primitives/update-config.js';
import { deleteRefs } from '../primitives/update-ref.js';
import { parseRefspec } from './internal/refspec.js';
import {
  assertRemoteNameUnnested,
  fetchesInto,
  listBranchReferrers,
  mapsTrackingNamespace,
  readRemoteConfig,
  rewriteTrackingFetchRefspecs,
  validateRemoteName,
} from './internal/remote-config.js';

const FORBIDDEN_URL_CHARS = /[\n\r\0]/;

const assertUrlSafe = (url: string): void => {
  if (FORBIDDEN_URL_CHARS.test(url)) {
    throw invalidOption('remote.url', 'url must not contain a newline or NUL');
  }
};

/** Compact view of a remote pulled from `.git/config`. */
export interface RemoteInfo {
  readonly name: string;
  readonly url: string;
  readonly pushUrl: string | undefined;
  readonly fetchRefspecs: ReadonlyArray<string>;
}

/** Local-only `show` payload: config view + tracking refs + tracking branches. */
export interface RemoteShow extends RemoteInfo {
  readonly trackingRefs: ReadonlyMap<RefName, ObjectId>;
  /** Branches merging from this remote: every `branch.<b>.merge` value, each split on spaces
   *  as git's `remote show` reads it; a branch configuring no merge is omitted. */
  readonly trackedBy: ReadonlyArray<{
    readonly branch: RefName;
    readonly merge: ReadonlyArray<string>;
  }>;
}

export interface RemoteListResult {
  readonly remotes: ReadonlyArray<RemoteInfo>;
}

export interface RemoteAddInput {
  readonly name: string;
  readonly url: string;
  readonly fetch?: string;
}
export interface RemoteAddResult {
  readonly remote: RemoteInfo;
}

export interface RemoteRemoveInput {
  readonly name: string;
}
export interface RemoteRemoveResult {
  readonly name: string;
  readonly removedTrackingRefs: ReadonlyArray<RefName>;
  readonly clearedBranches: ReadonlyArray<RefName>;
}

export interface RemoteRenameInput {
  readonly from: string;
  readonly to: string;
}
export interface RemoteRenameResult {
  readonly from: string;
  readonly to: string;
  readonly movedTrackingRefs: ReadonlyArray<RefName>;
  readonly rewrittenBranches: ReadonlyArray<RefName>;
}

export interface RemoteSetUrlInput {
  readonly name: string;
  readonly url: string;
  readonly push?: boolean;
}
export interface RemoteSetUrlResult {
  readonly remote: RemoteInfo;
}

export interface RemoteShowInput {
  readonly name: string;
}
export interface RemoteShowResult {
  readonly remote: RemoteShow;
}

const toRemoteInfo = (
  name: string,
  entry:
    | {
        readonly url?: string;
        readonly pushUrl?: string;
        readonly fetch?: ReadonlyArray<string>;
      }
    | undefined,
): RemoteInfo => ({
  name,
  url: entry?.url ?? '',
  pushUrl: entry?.pushUrl,
  fetchRefspecs: entry?.fetch ?? [],
});

export const remoteList = async (ctx: Context): Promise<RemoteListResult> => {
  await assertAcceptedRepository(ctx);
  const config = await readRemoteConfig(ctx);
  if (config.remote === undefined) return { remotes: [] };
  const remotes: RemoteInfo[] = [];
  for (const [name, entry] of config.remote) {
    remotes.push(toRemoteInfo(name, entry));
  }
  // config.remote keys are distinct, so the equal case is unreachable: a
  // binary -1/1 comparator suffices and `<` vs `<=` are indistinguishable.
  // Stryker disable next-line EqualityOperator: equivalent — names are distinct, so < and <= behave identically
  remotes.sort((left, right) => (left.name < right.name ? -1 : 1));
  return { remotes };
};

/** The `[remote "<name>"]` block a new remote writes: its url, then its fetch refspec. */
const addedRemoteOperations = (input: RemoteAddInput, fetchSpec: string): ConfigOperation[] => [
  { kind: 'set', section: 'remote', subsection: input.name, key: 'url', value: input.url },
  { kind: 'set', section: 'remote', subsection: input.name, key: 'fetch', value: fetchSpec },
];

export const remoteAdd = async (ctx: Context, input: RemoteAddInput): Promise<RemoteAddResult> => {
  await assertAcceptedRepository(ctx);
  const config = await readRemoteConfig(ctx);
  // git's own order: an existing remote refuses before its name is checked,
  // and the name's syntax before its nesting against the other remotes.
  if (config.remote?.has(input.name) === true) throw remoteExists(input.name);
  validateRemoteName(input.name);
  assertRemoteNameUnnested(config, input.name);
  assertUrlSafe(input.url);
  const fetchSpec = input.fetch ?? `+refs/heads/*:refs/remotes/${input.name}/*`;
  // parseRefspec throws REFSPEC_INVALID on bad input — the same code
  // `fetch`/`push` consumers raise, so callers get one consistent shape.
  parseRefspec(fetchSpec);
  await updateConfigOperations(ctx, addedRemoteOperations(input, fetchSpec));
  const remote = { name: input.name, url: input.url, pushUrl: undefined };
  return { remote: { ...remote, fetchRefspecs: [fetchSpec] } };
};

const listTrackingRefs = async (ctx: Context, name: string): Promise<ReadonlyArray<RefName>> => {
  const prefix = `refs/remotes/${name}/`;
  const all = await enumerateRefs(ctx);
  return all.filter((ref): ref is RefName => ref.startsWith(prefix));
};

/** Every ref under `refs/remotes/`, whatever remote it belongs to — the
 *  space a removal searches, since a refspec may aim anywhere inside it. */
const listRemoteTrackingRefs = async (ctx: Context): Promise<ReadonlyArray<RefName>> => {
  const all = await enumerateRefs(ctx);
  return all.filter((ref): ref is RefName => ref.startsWith('refs/remotes/'));
};

/**
 * The refs `remote remove <name>` deletes: those `<name>`'s own fetch
 * refspecs bring in, minus those any other configured remote's refspecs
 * bring in too — git never deletes a ref a second remote still fetches.
 */
const removableTrackingRefs = (
  config: ParsedConfig,
  name: string,
  candidates: ReadonlyArray<RefName>,
): ReadonlyArray<RefName> => {
  // Stryker disable next-line ArrayDeclaration: equivalent — `own` feeds only `fetchesInto` below, which skips every spec `destinationOf` cannot split on a colon; a one-element array holding a colon-free string therefore yields the same verdict as the empty one
  const own = config.remote?.get(name)?.fetch ?? [];
  const others = [...(config.remote ?? [])].filter(([other]) => other !== name);
  const keptElsewhere = (ref: RefName): boolean =>
    // Stryker disable next-line ArrayDeclaration: equivalent — same reason as `own` above; this fallback is consumed inline by `fetchesInto` and nowhere else
    others.some(([, entry]) => fetchesInto(entry.fetch ?? [], ref));
  return candidates.filter((ref) => fetchesInto(own, ref) && !keptElsewhere(ref));
};

/** The two branch keys whose value names a remote. */
const BRANCH_REMOTE_KEYS = ['remote', 'pushRemote'] as const;

interface BranchRemoteKey {
  readonly branch: string;
  readonly key: (typeof BRANCH_REMOTE_KEYS)[number];
}

/** Every `branch.<X>` key naming `name`, read by its last value, in the order git
 *  writes them: branches by the bytes of their names, which decides what a
 *  refused one leaves behind. */
const branchKeysNaming = (config: ParsedConfig, name: string): ReadonlyArray<BranchRemoteKey> =>
  [...(config.branch ?? [])]
    .sort(([left], [right]) => compareRefNames(left, right))
    .flatMap(([branch, entry]) =>
      BRANCH_REMOTE_KEYS.filter((key) => entry[key] === name).map((key) => ({ branch, key })),
    );

/** `branch.<X>.merge` goes with the `remote` key it pairs with. As git does, a
 *  key held several times is warned about and the removal goes on. */
const clearBranchKeyOperations = (keys: ReadonlyArray<BranchRemoteKey>): ConfigOperation[] =>
  keys.flatMap(({ branch, key }): ConfigOperation[] => {
    const at = {
      kind: 'removeEntry',
      section: 'branch',
      subsection: branch,
      whenDoubled: 'keep',
    } as const;
    const paired = key === 'remote' ? [key, 'merge'] : [key];
    return paired.map((removed) => ({ ...at, key: removed }));
  });

/** `remote.pushDefault` as git names it; a key held several times is warned about and kept. */
const PUSH_DEFAULT = { section: 'remote', key: 'pushDefault', whenDoubled: 'keep' } as const;

const REPOSITORY_SCOPES: ReadonlySet<ConfigScope> = new Set(['local', 'worktree']);

/** git rewrites the local `remote.pushDefault` when any value in one of the
 *  repository's own files names the remote; a value from outside them is left. */
const namesPushDefault = async (ctx: Context, name: string): Promise<boolean> => {
  const { values } = await getAllConfigValues({ ctx, key: 'remote.pushDefault' });
  return values.some(({ value, scope }) => value === name && REPOSITORY_SCOPES.has(scope));
};

interface Removal {
  readonly name: string;
  readonly branchKeys: ReadonlyArray<BranchRemoteKey>;
  readonly trackingRefs: ReadonlyArray<RefName>;
  readonly clearsPushDefault: boolean;
}

/** git's order, which decides what a refused lock leaves: the branch keys, then
 *  the tracking refs as ONE ref transaction, then the remote's section and the push
 *  default. */
const writeRemoval = async (ctx: Context, removal: Removal): Promise<void> => {
  const { name, branchKeys, trackingRefs } = removal;
  // A backend with no path for one of the refs refuses before the config is written.
  getRefStore(ctx).assertStorable(trackingRefs);
  if (branchKeys.length > 0) {
    await updateConfigOperations(ctx, clearBranchKeyOperations(branchKeys));
  }
  await deleteRefs(ctx, trackingRefs, { noDeref: true, reflogMessage: REMOTE_REMOVE_REFLOG });
  const pushDefault: ConfigOperation[] = removal.clearsPushDefault
    ? [{ kind: 'removeEntry', ...PUSH_DEFAULT }]
    : [];
  await updateConfigOperations(ctx, [
    { kind: 'removeSection', section: 'remote', subsection: name },
    ...pushDefault,
  ]);
};

export const remoteRemove = async (
  ctx: Context,
  input: RemoteRemoveInput,
): Promise<RemoteRemoveResult> => {
  await assertAcceptedRepository(ctx);
  const config = await readRemoteConfig(ctx);
  if (config.remote?.has(input.name) !== true) throw remoteNotConfigured(input.name);
  const trackingRefs = removableTrackingRefs(config, input.name, await listRemoteTrackingRefs(ctx));
  const branchKeys = branchKeysNaming(config, input.name);
  const clearsPushDefault = await namesPushDefault(ctx, input.name);
  await writeRemoval(ctx, { name: input.name, branchKeys, trackingRefs, clearsPushDefault });
  const clearedBranches = listBranchReferrers(config, input.name).map((referrer) => referrer.ref);
  return { name: input.name, removedTrackingRefs: trackingRefs, clearedBranches };
};

/** One tracking ref's resolved value, tagged by kind — the split
 *  `renameTrackingRefs` needs to create symbolic refs after direct ones
 *  and to treat each shape differently. */
type TrackingRefEntry =
  | { readonly kind: 'direct'; readonly name: RefName; readonly id: ObjectId }
  | { readonly kind: 'symbolic'; readonly name: RefName; readonly target: RefName };
type DirectTrackingRef = Extract<TrackingRefEntry, { kind: 'direct' }>;
type SymbolicTrackingRef = Extract<TrackingRefEntry, { kind: 'symbolic' }>;

/** One `[remote "<name>"]` block as `readConfig` parses it. */
type RemoteConfigEntry = NonNullable<ReturnType<NonNullable<ParsedConfig['remote']>['get']>>;

/** The remote names one rename moves tracking refs between. */
interface TrackingRename {
  readonly from: string;
  readonly to: string;
}

const readTrackingValues = async (
  ctx: Context,
  names: readonly RefName[],
): Promise<readonly TrackingRefEntry[]> => {
  const store = getRefStore(ctx);
  const entries: TrackingRefEntry[] = [];
  for (const name of names) {
    const resolved = await store.resolveDirect(name);
    if (resolved.kind === 'direct') entries.push({ kind: 'direct', name, id: resolved.id });
    else if (resolved.kind === 'symbolic') {
      entries.push({ kind: 'symbolic', name, target: resolved.target });
    }
  }
  return entries;
};

const isDirectEntry = (entry: TrackingRefEntry): entry is DirectTrackingRef =>
  entry.kind === 'direct';
const isSymbolicEntry = (entry: TrackingRefEntry): entry is SymbolicTrackingRef =>
  entry.kind === 'symbolic';

const REFS_PREFIX = 'refs/';
const REMOTES_PREFIX_LENGTH = 'refs/remotes/'.length;

/**
 * git's rewrite of a name a rename touches: the bytes at `refs/remotes/`'s
 * length, for as many bytes as the old remote name is long, replaced by the
 * new name — whatever those bytes spell and wherever the name lives.
 */
const spliceRemoteName = (value: string, rename: TrackingRename): string =>
  value.slice(0, REMOTES_PREFIX_LENGTH) +
  rename.to +
  value.slice(REMOTES_PREFIX_LENGTH + rename.from.length);

const renamedName = (name: RefName, rename: TrackingRename): RefName =>
  spliceRemoteName(name, rename) as RefName;

/** git's own rename message names the full ref paths, not the remote names. */
const trackingRenameMessage = (oldRef: RefName, newRef: RefName): string =>
  `remote: renamed ${oldRef} to ${newRef}`;

/**
 * A symref's target takes the same splice as the ref's own name, with no
 * check that it points inside the remote being renamed — so a target under
 * another namespace is rewritten into a dangling name, and one too short to
 * hold the slice has no bytes to overwrite and refuses.
 */
const rewriteSymbolicTarget = (target: RefName, rename: TrackingRename): RefName => {
  if (target.length < REMOTES_PREFIX_LENGTH + rename.from.length) {
    throw invalidRef(`symbolic ref target '${target}' is shorter than the renamed slice`);
  }
  return spliceRemoteName(target, rename) as RefName;
};

/** A symbolic tracking ref beside the two names git splices for it — both
 *  computed while the rename is prepared, before anything is written. */
interface RenamedSymref {
  readonly entry: SymbolicTrackingRef;
  readonly name: RefName;
  readonly target: RefName;
}

const prepareSymrefs = (
  symbolic: readonly SymbolicTrackingRef[],
  rename: TrackingRename,
): readonly RenamedSymref[] =>
  symbolic.map((entry) => ({
    entry,
    name: renamedName(entry.name, rename),
    target: rewriteSymbolicTarget(entry.target, rename),
  }));

/**
 * The refusal a rename's create meets at `target`, if any. git queues every
 * create with a null old id under `REF_NO_DEREF`, so a name that already
 * exists refuses — a symbolic ref reporting its referent's value, a
 * dangling one reporting absent (git's "dangling symref already exists").
 */
const existingNameConflict = async (
  ctx: Context,
  target: RefName,
): Promise<TsgitError | undefined> => {
  const options = { noDeref: true, expected: 'absent' } as const;
  const chain = await resolveWriteChain(getRefStore(ctx), target, options, looseFileOf(ctx));
  if (chain.old !== 'absent') return refUpdateConflict(target, 'absent', chain.old);
  return chain.danglingSymref ? refUpdateConflict(target, 'absent', 'absent') : undefined;
};

/**
 * git's rename is one transaction prepared before anything moves: every
 * renamed name that already exists refuses the whole rename, reporting the
 * first in `targets`' byte order, before any ref or log is written.
 */
const assertRenamedNamesFree = async (ctx: Context, targets: readonly RefName[]): Promise<void> => {
  for (const target of targets) {
    const conflict = await existingNameConflict(ctx, target);
    if (conflict !== undefined) throw conflict;
  }
};

/** A direct tracking ref's create under its renamed name — no log is
 *  created for it here. */
const directCreate = (entry: DirectTrackingRef, target: RefName): RefUpdate => ({
  kind: 'set',
  name: target,
  id: entry.id,
  expected: 'absent',
});

/** The single trailing same-id entry a moved log gains under its new name. */
const directRenameLogEntry = (entry: DirectTrackingRef, target: RefName): RefUpdate => ({
  kind: 'reflogOnly',
  name: target,
  reflog: { oldId: entry.id, newId: entry.id, message: trackingRenameMessage(entry.name, target) },
});

/**
 * Create every direct tracking ref under its renamed name in one batch,
 * each logged source's history moved onto the new name first and followed
 * by one rename entry — no log is created for a name that never had one.
 */
const createDirectTrackingRefs = async (
  ctx: Context,
  direct: readonly DirectTrackingRef[],
  rename: TrackingRename,
): Promise<void> => {
  const store = getRefStore(ctx);
  const updates: RefUpdate[] = [];
  for (const entry of direct) {
    const target = renamedName(entry.name, rename);
    updates.push(directCreate(entry, target));
    if (!(await store.hasReflog(entry.name))) continue;
    await store.moveReflog(entry.name, target);
    updates.push(directRenameLogEntry(entry, target));
  }
  await store.applyRefUpdates(updates);
};

/** Whether the backend moves a renamed symref's log wholesale (files) rather
 *  than copying it and keeping the old name's log (reftable). */
const movesSymrefLog = (ctx: Context): boolean =>
  transactionLogging(ctx).renamedSymrefLog === 'move-then-null-entry';

/**
 * Carry a symbolic tracking ref's log onto its renamed name before the old
 * name is deleted. The reftable backend copies it: the old name keeps its
 * log, and the `noDeref` delete appends the referent's value from before the
 * delete to it, as git's does.
 */
const carrySymbolicLog = async (ctx: Context, renamed: RenamedSymref): Promise<void> => {
  const store = getRefStore(ctx);
  await (movesSymrefLog(ctx)
    ? store.moveReflog(renamed.entry.name, renamed.name)
    : store.copyReflog(renamed.entry.name, renamed.name));
};

/** A symbolic tracking ref's create under its spliced name and target —
 *  with a null-id rename entry on the files backend only. */
const symbolicCreate = (ctx: Context, renamed: RenamedSymref): RefUpdate => {
  const { name, target } = renamed;
  if (!movesSymrefLog(ctx)) return { kind: 'setSymbolic', name, target };
  const zero = zeroOid(ctx.hashConfig);
  const message = trackingRenameMessage(renamed.entry.name, name);
  return { kind: 'setSymbolic', name, target, reflog: { oldId: zero, newId: zero, message } };
};

/** What a rename moves, proven movable before anything is written. */
interface PreparedRename {
  readonly direct: readonly DirectTrackingRef[];
  readonly symbolic: readonly RenamedSymref[];
  readonly oldNames: readonly RefName[];
  readonly renamedNames: readonly RefName[];
}

/**
 * Read the tracking refs under `refs/remotes/<from>/`, splice every symref's two
 * names (git splices them while it prepares the rename, so a target too short to
 * splice refuses ahead of any name conflict) and prove every renamed name free.
 */
const prepareTrackingRename = async (
  ctx: Context,
  rename: TrackingRename,
): Promise<PreparedRename> => {
  const resolved = await readTrackingValues(ctx, await listTrackingRefs(ctx, rename.from));
  const symbolic = prepareSymrefs(resolved.filter(isSymbolicEntry), rename);
  // Every renamed name, in the ref order git queues the rename in.
  const renamedNames = resolved.map((entry) => renamedName(entry.name, rename));
  await assertRenamedNamesFree(ctx, renamedNames);
  // Refused before any log moves, so no ref is left half renamed. A rename keeps what
  // follows the remote's name, so the new names tell for the old ones.
  getRefStore(ctx).assertStorable(renamedNames);
  const oldNames = resolved.map((entry) => entry.name);
  return { direct: resolved.filter(isDirectEntry), symbolic, oldNames, renamedNames };
};

/**
 * Create the direct refs, carry the symbolic refs' logs, delete every old name in
 * ONE ref transaction, and create the symbolic `<to>/HEAD` last, once its target
 * already exists.
 */
const moveTrackingRefs = async (
  ctx: Context,
  rename: TrackingRename,
  prepared: PreparedRename,
): Promise<void> => {
  await createDirectTrackingRefs(ctx, prepared.direct, rename);
  for (const renamed of prepared.symbolic) await carrySymbolicLog(ctx, renamed);
  await deleteRefs(ctx, prepared.oldNames, { noDeref: true });
  for (const renamed of prepared.symbolic) {
    await getRefStore(ctx).applyRefUpdates([symbolicCreate(ctx, renamed)]);
  }
};

/** The fetch refspec rewrite a rename makes on the renamed section: the
 *  existing entries wiped and every rewritten spec re-emitted through
 *  `appendEntry`, so order is kept and each spec keeps its own line (`set`
 *  would collapse them) — canonical specs rewritten, custom ones verbatim. */
const fetchRewriteOperations = (
  rename: TrackingRename,
  fetch: ReadonlyArray<string>,
): ConfigOperation[] => {
  const specs = rewriteTrackingFetchRefspecs(fetch, rename.from, rename.to);
  const entry = { section: 'remote', subsection: rename.to, key: 'fetch' } as const;
  const appends = specs.map((value): ConfigOperation => ({ kind: 'appendEntry', ...entry, value }));
  // With no spec at all, removing the absent key rewrites nothing, so no guard is needed.
  return [{ kind: 'removeEntry', ...entry }, ...appends];
};

/** The half of a rename's config rewrite git commits before it touches a
 *  ref: the section header alone, its values left naming the old remote. */
const renameSectionOperations = (rename: TrackingRename): ConfigOperation[] => [
  { kind: 'renameSection', section: 'remote', from: rename.from, to: rename.to },
];

/** The half git writes between preparing the ref move and committing it: the
 *  fetch refspecs rewritten and every branch key naming the remote re-pointed. */
const renameValueOperations = (
  rename: TrackingRename,
  fetch: ReadonlyArray<string>,
  branchKeys: ReadonlyArray<BranchRemoteKey>,
): ConfigOperation[] => [
  ...fetchRewriteOperations(rename, fetch),
  ...branchKeys.map(
    ({ branch, key }): ConfigOperation => ({
      kind: 'set',
      section: 'branch',
      subsection: branch,
      key,
      value: rename.to,
    }),
  ),
];

const renamePushDefault = async (ctx: Context, rename: TrackingRename): Promise<void> => {
  if (!(await namesPushDefault(ctx, rename.from))) return;
  await updateConfigOperations(ctx, [{ kind: 'set', ...PUSH_DEFAULT, value: rename.to }]);
};

/**
 * Everything a rename writes once the section carries the new name, answering
 * the refs it moved. git moves tracking refs only for a remote whose fetch
 * refspecs map into `refs/remotes/<from>/`, and the push default only with them.
 */
const writeRename = async (
  ctx: Context,
  rename: TrackingRename,
  fetch: ReadonlyArray<string>,
  branchKeys: ReadonlyArray<BranchRemoteKey>,
): Promise<readonly RefName[]> => {
  const prepared = mapsTrackingNamespace(fetch, rename.from)
    ? await prepareTrackingRename(ctx, rename)
    : undefined;
  // A refused value leaves every ref where it was.
  await updateConfigOperations(ctx, renameValueOperations(rename, fetch, branchKeys));
  if (prepared === undefined) return [];
  await moveTrackingRefs(ctx, rename, prepared);
  await renamePushDefault(ctx, rename);
  return prepared.renamedNames;
};

/** A backend with no path for the old name's tracking namespace refuses before the config is written. */
const assertRemoteStorable = (ctx: Context, name: string): void =>
  getRefStore(ctx).assertStorable([`refs/remotes/${name}` as RefName]);

/**
 * The configured remote a rename moves, once git's own checks pass in git's
 * order: the source is looked up, the target checked for an existing remote,
 * and only then the target's syntax.
 */
const renameSource = (config: ParsedConfig, rename: TrackingRename): RemoteConfigEntry => {
  const fromEntry = config.remote?.get(rename.from);
  if (fromEntry === undefined) throw remoteNotConfigured(rename.from);
  if (config.remote?.has(rename.to) === true) throw remoteExists(rename.to);
  validateRemoteName(rename.to);
  return fromEntry;
};

export const remoteRename = async (
  ctx: Context,
  input: RemoteRenameInput,
): Promise<RemoteRenameResult> => {
  await assertAcceptedRepository(ctx);
  const config = await readRemoteConfig(ctx);
  const fromEntry = renameSource(config, input);
  assertRemoteStorable(ctx, input.from);
  const branchKeys = branchKeysNaming(config, input.from);
  // git commits the section header before it prepares the ref move, so a
  // refused rename leaves the section renamed and its values untouched.
  await updateConfigOperations(ctx, renameSectionOperations(input));
  const movedTrackingRefs = await writeRename(ctx, input, fromEntry.fetch ?? [], branchKeys);
  const rewrittenBranches = listBranchReferrers(config, input.from).map((referrer) => referrer.ref);
  return { from: input.from, to: input.to, movedTrackingRefs, rewrittenBranches };
};

export const remoteSetUrl = async (
  ctx: Context,
  input: RemoteSetUrlInput,
): Promise<RemoteSetUrlResult> => {
  await assertAcceptedRepository(ctx);
  assertUrlSafe(input.url);
  const config = await readRemoteConfig(ctx);
  if (config.remote?.has(input.name) !== true) throw remoteNotConfigured(input.name);
  const key = input.push === true ? 'pushurl' : 'url';
  await updateConfigOperations(ctx, [
    {
      kind: 'set',
      section: 'remote',
      subsection: input.name,
      key,
      value: input.url,
    },
  ]);
  const refreshed = (await readConfig(ctx)).remote?.get(input.name);
  return { remote: toRemoteInfo(input.name, refreshed) };
};

/** Every ref `remote`'s fetch refspecs bring in, wherever it lives: git
 *  matches each refspec destination against the whole ref space, so a
 *  destination outside `refs/remotes/<name>/` selects refs there instead. */
const fetchedRefs = async (ctx: Context, remote: RemoteInfo): Promise<ReadonlyArray<RefName>> => {
  const all = await enumerateRefs(ctx);
  // git walks `refs/`, so `HEAD` is never a candidate even detached.
  return all.filter((ref) => ref.startsWith(REFS_PREFIX) && fetchesInto(remote.fetchRefspecs, ref));
};

/** Each of `names` that resolves to a direct value, with that value. */
const directTrackingValues = async (
  ctx: Context,
  names: ReadonlyArray<RefName>,
): Promise<ReadonlyMap<RefName, ObjectId>> => {
  const store = getRefStore(ctx);
  const values = new Map<RefName, ObjectId>();
  for (const name of names) {
    const direct = await store.resolveListed(name);
    if (direct.kind === 'direct') values.set(name, direct.id);
  }
  return values;
};

/** A name no `[remote "<name>"]` block configures still describes a remote:
 *  git treats the name itself as the url, with no refspec of its own. */
const adHocRemote = (name: string): RemoteInfo => ({
  name,
  url: name,
  pushUrl: undefined,
  fetchRefspecs: [],
});

/** git's `config_read_branches` + `add_local_to_show_info`: each merge value splits on
 *  spaces, and a branch with no merge value drops out. */
const mergingBranches = (config: ParsedConfig, remoteName: string): RemoteShow['trackedBy'] =>
  listBranchReferrers(config, remoteName)
    .map((referrer) => ({
      branch: referrer.ref,
      merge: referrer.merges.flatMap((value) => value.split(' ')),
    }))
    .filter((entry) => entry.merge.length > 0);

export const remoteShow = async (
  ctx: Context,
  input: RemoteShowInput,
): Promise<RemoteShowResult> => {
  await assertAcceptedRepository(ctx);
  const config = await readRemoteConfig(ctx);
  const entry = config.remote?.get(input.name);
  if (entry === undefined && input.name === '') throw remoteNotConfigured(input.name);
  const info = entry === undefined ? adHocRemote(input.name) : toRemoteInfo(input.name, entry);
  const trackingRefs = await directTrackingValues(ctx, await fetchedRefs(ctx, info));
  const trackedBy = mergingBranches(config, input.name);
  return { remote: { ...info, trackingRefs, trackedBy } };
};
