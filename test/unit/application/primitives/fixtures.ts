/**
 * Shared test fixtures for primitives —.
 */
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { invalidateConfigCache } from '../../../../src/application/primitives/config-read.js';
import { lstatIfReachable } from '../../../../src/application/primitives/internal/fs-probes.js';
import type { ObjectStore } from '../../../../src/application/primitives/object-store.js';
import type { PackRegistry } from '../../../../src/application/primitives/pack-registry.js';
import {
  commitGraphChainPath,
  commitGraphPath,
} from '../../../../src/application/primitives/path-layout.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import { writeTree } from '../../../../src/application/primitives/write-tree.js';
import { pathTooLong, permissionDenied } from '../../../../src/domain/error.js';
import type { GitIndex, IndexEntry } from '../../../../src/domain/git-index/index-entry.js';
import { serializeIndex } from '../../../../src/domain/git-index/index-writer.js';
import { bytesToHex, lossyView } from '../../../../src/domain/objects/encoding.js';
import { FILE_MODE } from '../../../../src/domain/objects/file-mode.js';
import { serializeObject } from '../../../../src/domain/objects/git-object.js';
import type {
  AuthorIdentity,
  Blob,
  Commit,
  FileMode,
  FilePath,
  GitObject,
  ObjectId,
  ObjectType,
  RefName,
} from '../../../../src/domain/objects/index.js';
import { serializeHeader } from '../../../../src/domain/objects/index.js';
import { treeEntry } from '../../../../src/domain/objects/tree.js';
import { type PackedRefEntry, serializePackedRefs } from '../../../../src/domain/refs/index.js';
import { computeLooseObjectPath } from '../../../../src/domain/storage/loose-path.js';
import type { Context } from '../../../../src/ports/context.js';
import type { DirEntry, FileStat, FileSystem } from '../../../../src/ports/file-system.js';
import {
  buildCommitGraphBytes,
  type CommitGraphCommitModel,
  type CommitGraphLayerModel,
} from '../../domain/commit/arbitraries.js';

/**
 * Write `core.maxTreeDepth = <value>` to `ctx`'s `.git/config` and invalidate
 * the per-`Context` config cache so a subsequent read observes it. `value` is
 * the raw config string (not a number) so callers can seed malformed grammar
 * (`'2.5'`, `''`, etc.) alongside valid values.
 */
export const seedMaxTreeDepth = async (ctx: Context, value: string): Promise<void> => {
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, `[core]\n\tmaxTreeDepth = ${value}\n`);
  invalidateConfigCache(ctx);
};

/** A path with exactly `slashes` slashes: `d0/d1/…/d{slashes}`. */
export const deepIndexPath = (slashes: number): string =>
  Array.from({ length: slashes + 1 }, (_unused, i) => `d${i}`).join('/');

/**
 * Fixed leaf content `buildTreeChain` writes at the bottom of its chain. A
 * caller that wants to compare `buildTreeChain`'s output against an
 * independently-synthesised tree for the same depth (e.g. a
 * `synthesizeTreeFromIndex`/`writeNestedTree` round-trip) writes a blob with
 * this SAME content — content-addressing then makes the two blob ids equal
 * regardless of which writer produced them, without threading an id across
 * the two call sites.
 */
export const DEEP_CHAIN_LEAF_CONTENT = 'deep-chain-leaf';

/**
 * Build a `depth`-level nested tree chain: one leaf blob at the bottom,
 * wrapped in `depth` levels of single-entry directory trees named
 * `d0`..`d{depth}` — the exact shape `synthesizeTreeFromIndex` and
 * `writeNestedTree` produce for a single entry at `deepIndexPath(depth)`.
 * `depth` follows the same slash-count convention as `deepIndexPath` and
 * `seedMaxTreeDepth`'s callers. Returns the root tree's `ObjectId`.
 */
export async function buildTreeChain(ctx: Context, depth: number): Promise<ObjectId> {
  const leafId = await writeObject(ctx, {
    type: 'blob',
    content: new TextEncoder().encode(DEEP_CHAIN_LEAF_CONTENT),
    id: '' as ObjectId,
  });
  let childId: ObjectId = leafId;
  let childMode: FileMode = FILE_MODE.REGULAR;
  for (let segment = depth; segment >= 0; segment -= 1) {
    childId = await writeTree(ctx, [treeEntry(childMode, `d${segment}` as FilePath, childId)]);
    childMode = FILE_MODE.DIRECTORY;
  }
  return childId;
}

const SHARED_SUBTREE_AUTHOR: AuthorIdentity = {
  name: 'A U Thor',
  email: 'author@example.com',
  timestamp: 0,
  timezoneOffset: '+0000',
};

async function writeSharedSubtreeBlob(ctx: Context, content: string): Promise<ObjectId> {
  const blob: Blob = {
    type: 'blob',
    content: new TextEncoder().encode(content),
    id: '' as ObjectId,
  };
  return writeObject(ctx, blob);
}

async function writeSharedSubtreeCommit(
  ctx: Context,
  tree: ObjectId,
  parents: ReadonlyArray<ObjectId>,
  message: string,
): Promise<ObjectId> {
  const commit: Commit = {
    type: 'commit',
    id: '' as ObjectId,
    data: {
      tree,
      parents,
      author: SHARED_SUBTREE_AUTHOR,
      committer: SHARED_SUBTREE_AUTHOR,
      message,
      extraHeaders: [],
    },
  };
  return writeObject(ctx, commit);
}

export interface SharedSubtreeChain {
  readonly c0: ObjectId;
  readonly c1: ObjectId;
  readonly c2: ObjectId;
  readonly c3: ObjectId;
}

/**
 * A shared-subtree commit chain: `c0` adds `a/one`, `a/two`, `b/one`; `c1`
 * edits `a/one` (tree `a` changes, tree `b` is reused wholesale from `c0`);
 * `c2` adds `b/two` (tree `b` changes, tree `a` is reused wholesale from
 * `c1`); `c3` is an empty commit reusing `c2`'s own root tree verbatim.
 * Exercises both a first-encounter subtree (new emission) and a repeated
 * one (skipped emission, and — once the closure prunes — skipped descent)
 * in the same walk.
 */
export async function buildSharedSubtreeChain(ctx: Context): Promise<SharedSubtreeChain> {
  const aOneV0 = await writeSharedSubtreeBlob(ctx, 'a/one v0');
  const aTwo = await writeSharedSubtreeBlob(ctx, 'a/two');
  const bOne = await writeSharedSubtreeBlob(ctx, 'b/one');
  const treeA0 = await writeTree(ctx, [
    treeEntry(FILE_MODE.REGULAR, 'one' as FilePath, aOneV0),
    treeEntry(FILE_MODE.REGULAR, 'two' as FilePath, aTwo),
  ]);
  const treeB0 = await writeTree(ctx, [treeEntry(FILE_MODE.REGULAR, 'one' as FilePath, bOne)]);
  const tree0 = await writeTree(ctx, [
    treeEntry(FILE_MODE.DIRECTORY, 'a' as FilePath, treeA0),
    treeEntry(FILE_MODE.DIRECTORY, 'b' as FilePath, treeB0),
  ]);
  const c0 = await writeSharedSubtreeCommit(ctx, tree0, [], 'c0');

  const aOneV1 = await writeSharedSubtreeBlob(ctx, 'a/one v1');
  const treeA1 = await writeTree(ctx, [
    treeEntry(FILE_MODE.REGULAR, 'one' as FilePath, aOneV1),
    treeEntry(FILE_MODE.REGULAR, 'two' as FilePath, aTwo),
  ]);
  const tree1 = await writeTree(ctx, [
    treeEntry(FILE_MODE.DIRECTORY, 'a' as FilePath, treeA1),
    treeEntry(FILE_MODE.DIRECTORY, 'b' as FilePath, treeB0),
  ]);
  const c1 = await writeSharedSubtreeCommit(ctx, tree1, [c0], 'c1');

  const bTwo = await writeSharedSubtreeBlob(ctx, 'b/two');
  const treeB1 = await writeTree(ctx, [
    treeEntry(FILE_MODE.REGULAR, 'one' as FilePath, bOne),
    treeEntry(FILE_MODE.REGULAR, 'two' as FilePath, bTwo),
  ]);
  const tree2 = await writeTree(ctx, [
    treeEntry(FILE_MODE.DIRECTORY, 'a' as FilePath, treeA1),
    treeEntry(FILE_MODE.DIRECTORY, 'b' as FilePath, treeB1),
  ]);
  const c2 = await writeSharedSubtreeCommit(ctx, tree2, [c1], 'c2');

  const c3 = await writeSharedSubtreeCommit(ctx, tree2, [c2], 'c3');

  return { c0, c1, c2, c3 };
}

/**
 * Create `depth` nested directories under `ctx.layout.workDir` in the
 * **memory** adapter, with one leaf file (`leaf`) at the bottom. Every
 * level reuses the SAME single-character directory name (`a`) — the chain
 * has no siblings, so no name collision is possible, and a 1-byte segment
 * maximises how deep a fixture can go before `validateWalkedEntryPath`'s own
 * 4096-byte total-path cap (independent of `core.maxTreeDepth`) becomes the
 * binding constraint rather than the depth guard under test.
 * `createMemoryContext()` has no path-length limit, so the same fixture runs
 * identically on linux, macOS and Windows — a real on-disk deep checkout
 * would fail with `File name too long` long before reaching a realistic
 * `core.maxTreeDepth`. `depth` follows `walkWorkingTree`'s own counter: the
 * deepest directory frame the walker enters is checked against the depth
 * guard at exactly this value.
 */
export async function seedDeepWorkingTree(ctx: Context, depth: number): Promise<void> {
  const chain = Array.from({ length: depth }, () => 'a').join('/');
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${chain}/leaf`, 'leaf');
}

/**
 * Like {@link seedDeepWorkingTree}, but the deepest directory is left EMPTY
 * (no leaf file). Even a single-character leaf name pushes a `depth`-2048
 * chain's leaf path one byte past `validateWalkedEntryPath`'s 4096-byte
 * total-path cap, so a fixture probing right at that boundary must stop one
 * segment short of a leaf.
 */
export async function seedDeepEmptyWorkingTree(ctx: Context, depth: number): Promise<void> {
  const chain = Array.from({ length: depth }, () => 'a').join('/');
  await ctx.fs.mkdir(`${ctx.layout.workDir}/${chain}`);
}

/**
 * Like {@link seedDeepEmptyWorkingTree}, but plants one 1-character leaf
 * file one level short of the bottom instead of leaving the whole chain
 * empty — a positive oracle for "the walk actually descended" rather than
 * merely "didn't throw". The deepest directory (`depth`) stays empty, so
 * the boundary {@link seedDeepEmptyWorkingTree} probes (walking exactly to
 * `depth` without throwing) is unchanged; the leaf sits one level up, at
 * `depth - 1`.
 *
 * No leaf fits any deeper: a 1-character leaf inside the `depth`-th
 * directory would be `2*depth + 1` bytes, one byte past
 * `validateWalkedEntryPath`'s 4096-byte total-path cap (independent of
 * `core.maxTreeDepth`); the same leaf one level up, inside the
 * `(depth - 1)`-th directory, is `2*depth - 1` bytes — safely under it.
 * Returns the leaf's repo-relative path.
 */
export async function seedDeepWorkingTreeWithNearBottomLeaf(
  ctx: Context,
  depth: number,
): Promise<string> {
  const leafParent = Array.from({ length: depth - 1 }, () => 'a').join('/');
  const leafPath = `${leafParent}/x`;
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${leafPath}`, 'leaf');
  const chain = Array.from({ length: depth }, () => 'a').join('/');
  await ctx.fs.mkdir(`${ctx.layout.workDir}/${chain}`);
  return leafPath;
}

export interface BuildSeededContextParts {
  readonly objects?: ReadonlyArray<GitObject>;
  readonly refs?: ReadonlyArray<{ readonly name: RefName; readonly id: ObjectId }>;
  readonly packedRefs?: ReadonlyArray<PackedRefEntry>;
  readonly index?: GitIndex;
  readonly signal?: AbortSignal;
  /** Repository hash algorithm; defaults to `createMemoryContext`'s own default (sha1). */
  readonly algorithm?: 'sha1' | 'sha256';
}

export async function buildSeededContext(parts: BuildSeededContextParts = {}): Promise<Context> {
  const ctx = createMemoryContext({
    ...(parts.signal !== undefined ? { signal: parts.signal } : {}),
    ...(parts.algorithm !== undefined ? { algorithm: parts.algorithm } : {}),
  });
  const { gitDir } = ctx.layout;

  // Seed objects
  for (const object of parts.objects ?? []) {
    const bytes = serializeObject(object, ctx.hashConfig);
    const id = (await ctx.hash.hashHex(bytes)) as ObjectId;
    const loosePath = `${gitDir}/objects/${computeLooseObjectPath(id)}`;
    const compressed = await ctx.compressor.deflate(bytes);
    await ctx.fs.write(loosePath, compressed);
  }

  // Seed loose refs
  for (const ref of parts.refs ?? []) {
    await ctx.fs.writeUtf8(`${gitDir}/${ref.name}`, `${ref.id}\n`);
  }

  // Seed packed-refs
  if (parts.packedRefs !== undefined && parts.packedRefs.length > 0) {
    const serialized = serializePackedRefs({
      entries: parts.packedRefs,
      peeling: 'none',
      sorted: false,
    });
    await ctx.fs.writeUtf8(`${gitDir}/packed-refs`, serialized);
  }

  // Seed index (with SHA1 trailer so parseIndex accepts it).
  if (parts.index !== undefined) {
    const indexBytes = await serializeIndexFixtureAsync(parts.index, ctx);
    await ctx.fs.write(`${gitDir}/index`, indexBytes);
  }

  return ctx;
}

/** A consumer's own adapter: its renames are methods of a class that read their receiver. */
class ReceiverReadingRename {
  constructor(private readonly inner: FileSystem) {}

  rename(src: string, dst: string): Promise<void> {
    return this.inner.rename(src, dst);
  }
}

class ReceiverReadingAtomicRename extends ReceiverReadingRename {
  atomicRename(src: string, dst: string): Promise<void> {
    return this.rename(src, dst);
  }
}

export const RECEIVER_READING_RENAMES = [
  { member: 'rename', Adapter: ReceiverReadingRename },
  { member: 'atomicRename', Adapter: ReceiverReadingAtomicRename },
] as const;

/** `base` on an `Adapter` whose renames break when they are called detached from it. */
export const withReceiverReadingRename = (
  base: Context,
  Adapter: (typeof RECEIVER_READING_RENAMES)[number]['Adapter'],
): Context => {
  const { rename: _rename, atomicRename: _atomicRename, ...others } = base.fs;
  return { ...base, fs: Object.assign(new Adapter(base.fs), others) };
};

/** The longest component a POSIX file system names. */
const NAME_MAX = 255;

const isTooLong = (path: unknown): path is string =>
  typeof path === 'string' && path.split('/').some((part) => part.length > NAME_MAX);

/** The port methods whose second argument is a path too; another one's is content or a mode. */
const TWO_PATH_METHODS: ReadonlySet<PropertyKey> = new Set([
  'rename',
  'atomicRename',
  'renameDirectory',
  'symlink',
]);

/** The port methods that create the directories above their path. */
const CREATING_METHODS: ReadonlySet<PropertyKey> = new Set([
  'write',
  'writeUtf8',
  'writeExclusive',
  'append',
  'mkdir',
]);

const aboveLongComponent = (path: string): string => {
  const parts = path.split('/');
  return parts.slice(0, parts.findIndex(isTooLong)).join('/');
};

/** `base` on a file system that refuses a path with a component longer than {@link NAME_MAX}. As
 *  on a real one, a path under a directory that is not there is absent before it is too long. */
export const withNameLimit = (base: Context): Context => ({
  ...base,
  fs: new Proxy(base.fs, {
    get: (target, key) => {
      const member: unknown = Reflect.get(target, key);
      if (typeof member !== 'function') return member;
      return (...args: ReadonlyArray<unknown>) => {
        const paths = args.slice(0, TWO_PATH_METHODS.has(key) ? 2 : 1);
        const refused = paths.find(isTooLong);
        if (refused === undefined) return member.apply(target, args);
        const refuse = (): Promise<never> => Promise.reject(pathTooLong(refused));
        if (CREATING_METHODS.has(key)) return refuse();
        return target
          .exists(aboveLongComponent(refused))
          .then((isThere) => (isThere ? refuse() : member.apply(target, args)));
      };
    },
  }),
});

/** `base` on a file system whose paths cannot hold a byte that is not UTF-8, as on macOS. */
export const withoutRawBytes = (base: Context): Context => ({
  ...base,
  fs: { ...base.fs, holdsRawBytes: false },
});

/** A context whose text writes to the paths ending in `suffix` are denied. */
export const refusingWrite = (base: Context, suffix: string): Context => ({
  ...base,
  fs: {
    ...base.fs,
    writeUtf8: async (path, content) => {
      if (path.endsWith(suffix)) throw permissionDenied(path);
      return base.fs.writeUtf8(path, content);
    },
  },
});

/** {@link withoutRawBytes}, where a raw path also reaches the file its U+FFFD spelling names, as in a browser. */
export const readingRawAsDecoded = (base: Context): Context => {
  const { fs, ...rest } = withoutRawBytes(base);
  return {
    ...rest,
    fs: {
      ...fs,
      lstat: (path) => fs.lstat(lossyView(path)),
      lstatIfReachable: (path) => lstatIfReachable(fs, lossyView(path)),
    },
  };
};

/**
 * Write hand-built object *content* bytes as a loose object, bypassing every
 * domain serializer (`serializeObject`/`serializeTreeContent`). Used to plant
 * tree bodies whose entry order or entry names a canonicalising writer
 * (`writeTree`/`writeObject`) would never produce on disk — e.g. an unsorted
 * or invalid-name tree — so a raw reader observes the exact bytes a
 * corrupt/adversarial repository could contain.
 */
export async function writeRawObjectBytes(
  ctx: Context,
  type: ObjectType,
  content: Uint8Array,
): Promise<ObjectId> {
  const header = serializeHeader(type, content.length);
  const bytes = new Uint8Array(header.length + content.length);
  bytes.set(header, 0);
  bytes.set(content, header.length);
  const id = (await ctx.hash.hashHex(bytes)) as ObjectId;
  const loosePath = `${ctx.layout.gitDir}/objects/${computeLooseObjectPath(id)}`;
  const compressed = await ctx.compressor.deflate(bytes);
  await ctx.fs.write(loosePath, compressed);
  return id;
}

const FORGED_TAG_ID = 'a1'.repeat(20) as ObjectId;

/**
 * Plant a loose tag naming `target` under `id`, an id its bytes do not hash
 * to — links a chain only a store read without hash verification can follow.
 */
export async function writeForgedTag(
  ctx: Context,
  id: ObjectId,
  target: ObjectId,
): Promise<ObjectId> {
  const content = new TextEncoder().encode(
    `object ${target}\ntype tag\ntag loop\ntagger A <a@a> 0 +0000\n\nloop\n`,
  );
  const header = serializeHeader('tag', content.length);
  const bytes = new Uint8Array([...header, ...content]);
  const loosePath = `${ctx.layout.gitDir}/objects/${computeLooseObjectPath(id)}`;
  await ctx.fs.write(loosePath, await ctx.compressor.deflate(bytes));
  return id;
}

/**
 * Plant a loose tag naming itself under an id its bytes do not hash to — a
 * loop only a store read without hash verification can hold.
 */
export const writeForgedTagLoop = (ctx: Context): Promise<ObjectId> =>
  writeForgedTag(ctx, FORGED_TAG_ID, FORGED_TAG_ID);

/**
 * Overwrite an already-hashed loose object's on-disk file with a header
 * whose size claim disagrees with `content`'s real length — a size-lying
 * loose object at the id's real (honest) path. `id` is the hash of the
 * HONEST bytes (from `writeRawObjectBytes` or an equivalent hash), so a
 * reader that looks the id up still finds the file; only the stored header
 * lies about the body it precedes.
 */
export async function writeLooseWithDeclaredSize(
  ctx: Context,
  id: ObjectId,
  type: ObjectType,
  declaredSize: number,
  content: Uint8Array,
): Promise<void> {
  const bytes = looseBytesWithClaim(type, declaredSize, content);
  const loosePath = `${ctx.layout.gitDir}/objects/${computeLooseObjectPath(id)}`;
  const compressed = await ctx.compressor.deflate(bytes);
  await ctx.fs.write(loosePath, compressed);
}

/**
 * Plant a size-lying loose object at the SHA-1 of its own stored bytes (a
 * claim that disagrees with `content`), git's shape for a planted liar. Call
 * it before any read touches the id's fanout prefix: the loose fanout cache
 * only learns tsgit's own writes.
 */
export async function writeSelfHashedLooseWithDeclaredSize(
  ctx: Context,
  type: ObjectType,
  declaredSize: number,
  content: Uint8Array,
): Promise<ObjectId> {
  const bytes = looseBytesWithClaim(type, declaredSize, content);
  const id = (await ctx.hash.hashHex(bytes)) as ObjectId;
  const loosePath = `${ctx.layout.gitDir}/objects/${computeLooseObjectPath(id)}`;
  await ctx.fs.write(loosePath, await ctx.compressor.deflate(bytes));
  return id;
}

function looseBytesWithClaim(
  type: ObjectType,
  declaredSize: number,
  content: Uint8Array,
): Uint8Array {
  const header = serializeHeader(type, declaredSize);
  const bytes = new Uint8Array(header.length + content.length);
  bytes.set(header, 0);
  bytes.set(content, header.length);
  return bytes;
}

/**
 * No-dereference audit helper: a context whose `ctx.fs.read` throws if ever called with
 * `symlinkPath` — the no-dereference discipline made a hard failure instead
 * of a passive spy assertion.
 */
export const refuseReadOnSymlink = (base: Context, symlinkPath: string): Context => ({
  ...base,
  fs: {
    ...base.fs,
    read: async (p: string): Promise<Uint8Array> => {
      if (p === symlinkPath)
        throw new Error(`no-dereference violation: ctx.fs.read called on ${p}`);
      return base.fs.read(p);
    },
  },
});

/**
 * Synthesize a Node-shaped `lstat`/`openWithNoFollow` identity for ONE path
 * on top of the memory adapter's real behaviour — the only way to reach the
 * `ino !== 0` branch of the HEAD-slot reader under a test harness, since the
 * memory adapter's own `lstat` always reports `ino: 0`. `identity` is a
 * mutable handle a test can update between two calls to flip exactly one
 * field (mtimeNs, ctimeNs, ino, or size) while holding the others fixed;
 * `size` left `undefined` falls back to the real file's byte length so
 * content still round-trips correctly by default.
 */
export interface NodeIdentityFixture {
  readonly ctx: Context;
  readonly identity: {
    mtimeNs: bigint;
    ctimeNs: bigint;
    ino: number;
    size: number | undefined;
  };
}

export function withNodeIdentity(base: Context, path: string): NodeIdentityFixture {
  const identity = {
    mtimeNs: 1_000_000n,
    ctimeNs: 1_000_000n,
    ino: 7,
    size: undefined as number | undefined,
  };
  const shape = (stat: FileStat): FileStat => ({
    ...stat,
    mtimeNs: identity.mtimeNs,
    ctimeNs: identity.ctimeNs,
    ino: identity.ino,
    size: identity.size ?? stat.size,
  });
  const ctx: Context = {
    ...base,
    fs: {
      ...base.fs,
      lstat: async (p: string): Promise<FileStat> => {
        const stat = await base.fs.lstat(p);
        return p === path ? shape(stat) : stat;
      },
      openWithNoFollow: async (p, mode) => {
        const handle = await base.fs.openWithNoFollow(p, mode);
        return p === path ? { ...handle, stat: async () => shape(await handle.stat()) } : handle;
      },
    },
  };
  return { ctx, identity };
}

/**
 * Instrument a Context by wrapping its fs with call-tracking. Returns the wrapped
 * context and a `calls()` accessor that returns the ordered list of fs operations.
 */
export interface InstrumentedContext {
  readonly ctx: Context;
  readonly calls: () => ReadonlyArray<{ readonly method: string; readonly path: string }>;
}

export function instrumentedContext(base: Context): InstrumentedContext {
  const log: Array<{ method: string; path: string }> = [];
  const record = (method: string, path: string): void => {
    log.push({ method, path });
  };

  const wrappedFs: FileSystem = {
    ...(base.fs.holdsRawBytes === undefined ? {} : { holdsRawBytes: base.fs.holdsRawBytes }),
    read: async (p) => {
      record('read', p);
      return base.fs.read(p);
    },
    readSlice: async (p, o, l) => {
      record('readSlice', p);
      return base.fs.readSlice(p, o, l);
    },
    readUtf8: async (p) => {
      record('readUtf8', p);
      return base.fs.readUtf8(p);
    },
    write: async (p, d) => {
      record('write', p);
      return base.fs.write(p, d);
    },
    writeStream: async (p, source) => {
      record('writeStream', p);
      return base.fs.writeStream(p, source);
    },
    writeExclusive: async (p, d) => {
      record('writeExclusive', p);
      return base.fs.writeExclusive(p, d);
    },
    writeUtf8: async (p, c) => {
      record('writeUtf8', p);
      return base.fs.writeUtf8(p, c);
    },
    append: async (p, c) => {
      record('append', p);
      return base.fs.append(p, c);
    },
    exists: async (p) => {
      record('exists', p);
      return base.fs.exists(p);
    },
    stat: async (p): Promise<FileStat> => {
      record('stat', p);
      return base.fs.stat(p);
    },
    lstat: async (p): Promise<FileStat> => {
      record('lstat', p);
      return base.fs.lstat(p);
    },
    readdir: async (p): Promise<ReadonlyArray<DirEntry>> => {
      record('readdir', p);
      return base.fs.readdir(p);
    },
    mkdir: async (p) => {
      record('mkdir', p);
      return base.fs.mkdir(p);
    },
    rm: async (p) => {
      record('rm', p);
      return base.fs.rm(p);
    },
    rmdir: async (p) => {
      record('rmdir', p);
      return base.fs.rmdir?.(p);
    },
    rename: async (s, d) => {
      record('rename', `${s}->${d}`);
      return base.fs.rename(s, d);
    },
    readlink: async (p) => {
      record('readlink', p);
      return base.fs.readlink(p);
    },
    symlink: async (t, p) => {
      record('symlink', p);
      return base.fs.symlink(t, p);
    },
    chmod: async (p, m) => {
      record('chmod', p);
      return base.fs.chmod(p, m);
    },
    rmRecursive: async (p) => {
      record('rmRecursive', p);
      return base.fs.rmRecursive(p);
    },
    openWithNoFollow: async (p, m) => {
      record('openWithNoFollow', p);
      return base.fs.openWithNoFollow(p, m);
    },
    homedir: () => base.fs.homedir(),
    xdgConfigHome: () => base.fs.xdgConfigHome(),
    systemConfigPath: () => base.fs.systemConfigPath(),
  };

  const ctx: Context = {
    ...base,
    fs: wrappedFs,
  };
  return {
    ctx,
    calls: () => log.slice(),
  };
}

/**
 * Serialize a GitIndex through's serializeIndex, producing bytes
 * suitable for `ctx.fs.write('.git/index',...)`. readIndex tests
 * use this to round-trip without needing a writeIndex primitive.
 */
/**
 * Serialize a GitIndex with a trailing SHA1 checksum so that parseIndex
 * accepts the round-trip.'s `serializeIndex` omits the trailer;
 * this fixture adds it for readIndex tests.
 */
export async function serializeIndexFixtureAsync(
  index: GitIndex,
  ctx: Context,
): Promise<Uint8Array> {
  const body = serializeIndex(index, ctx.hashConfig.digestLength);
  const hex = await ctx.hash.hashHex(body);
  const trailer = new Uint8Array(20);
  for (let i = 0; i < 20; i += 1) {
    trailer[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  const out = new Uint8Array(body.length + 20);
  out.set(body, 0);
  out.set(trailer, body.length);
  return out;
}

/**
 * Synchronous alias returning only the body (no trailer). Exposed for step 1
 * self-test which only checks size-shape, not parse round-trip.
 */
export function serializeIndexFixture(index: GitIndex): Uint8Array {
  return serializeIndex(index, 20);
}

const byOidAscending = (a: Commit, b: Commit): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** A valid commit-graph layer set covers every parent it references; encoding
 *  an absent one as position 0 would forge a phantom edge to whichever commit
 *  sorts first and silently weaken every assertion built on the graph. */
function requireCovered<V>(covered: ReadonlyMap<ObjectId, V>, parent: ObjectId): V {
  const value = covered.get(parent);
  if (value === undefined) {
    throw new Error(`commit-graph fixture: parent ${parent} is outside every layer`);
  }
  return value;
}

/**
 * Git's corrected commit dates over the whole layer set, base → tip:
 * `generation = max(committerDate, max(parentGeneration) + 1)`. Iterative so a
 * long fixture chain cannot overflow the stack; each commit is settled only
 * once every parent it names already is.
 */
function correctedCommitDates(commits: ReadonlyArray<Commit>): ReadonlyMap<ObjectId, number> {
  const byOid = new Map(commits.map((commit) => [commit.id, commit]));
  const generations = new Map<ObjectId, number>();
  for (const start of commits) {
    const pending: ObjectId[] = [start.id];
    while (pending.length > 0) {
      const oid = pending[pending.length - 1]!;
      const parents = requireCovered(byOid, oid).data.parents;
      const unsettled = parents.filter((parent) => !generations.has(parent));
      if (unsettled.length > 0) {
        for (const parent of unsettled) pending.push(requireCovered(byOid, parent).id);
        continue;
      }
      pending.pop();
      const commit = requireCovered(byOid, oid);
      const fromParents = parents.map((parent) => requireCovered(generations, parent) + 1);
      generations.set(oid, Math.max(commit.data.committer.timestamp, ...fromParents));
    }
  }
  return generations;
}

function layerModelFor(
  sorted: ReadonlyArray<Commit>,
  positionOf: ReadonlyMap<ObjectId, number>,
  generations: ReadonlyMap<ObjectId, number>,
  baseGraphHashes: ReadonlyArray<ObjectId>,
): CommitGraphLayerModel {
  const commits: CommitGraphCommitModel[] = sorted.map((commit) => ({
    oid: commit.id,
    rootTree: commit.data.tree,
    parentPositions: commit.data.parents.map((parent) => requireCovered(positionOf, parent)),
    generationV1: 1,
    committerDate: commit.data.committer.timestamp,
    generationV2Offset: requireCovered(generations, commit.id) - commit.data.committer.timestamp,
  }));
  return {
    hashVersion: 1,
    numBaseGraphs: baseGraphHashes.length,
    baseGraphHashes,
    includeGenerationData: true,
    commits,
  };
}

/**
 * Write a real `commit-graph` (single-file, `layers.length === 1`) or chain
 * (`layers.length > 1`, base → tip) encoding the given REAL commits, via the
 * domain parser's own test encoder. Each layer is sorted by
 * oid — the on-disk fanout/OIDL requirement — and parent references are
 * resolved to GLOBAL positions across the concatenated layer ordering, the
 * same arithmetic `read-commit-graph.ts` decodes. Generations are git's own
 * corrected commit dates, so a fixture graph orders a walk exactly as a
 * git-written one does. Refuses a layer set that omits a referenced parent.
 */
export async function writeCommitGraph(
  ctx: Context,
  layers: ReadonlyArray<ReadonlyArray<Commit>>,
): Promise<void> {
  const gitDir = ctx.layout.gitDir;
  const positionOf = new Map<ObjectId, number>();
  let cumulative = 0;
  const sortedLayers = layers.map((layerCommits) => {
    const sorted = [...layerCommits].sort(byOidAscending);
    sorted.forEach((commit, i) => {
      positionOf.set(commit.id, cumulative + i);
    });
    cumulative += sorted.length;
    return sorted;
  });
  const generations = correctedCommitDates(layers.flat());

  if (sortedLayers.length === 1) {
    const bytes = buildCommitGraphBytes(
      layerModelFor(sortedLayers[0]!, positionOf, generations, []),
    );
    await ctx.fs.write(commitGraphPath(gitDir), bytes);
    return;
  }

  const hashes: ObjectId[] = [];
  for (const sorted of sortedLayers) {
    const bytes = buildCommitGraphBytes(
      layerModelFor(sorted, positionOf, generations, [...hashes]),
    );
    const hash = await stampTrailer(ctx, bytes);
    hashes.push(hash);
    await ctx.fs.write(`${gitDir}/objects/info/commit-graphs/graph-${hash}.graph`, bytes);
  }
  await ctx.fs.writeUtf8(commitGraphChainPath(gitDir), `${hashes.join('\n')}\n`);
}

const GRAPH_HEADER_SIZE = 8;
const GRAPH_CHUNK_ROW_SIZE = 12;
const GRAPH_OID_SIZE = 20;
const GRAPH_FANOUT_LAST_BUCKET = 255;
const GENERATION_OVERFLOW_FLAG = 0x80000000;

const graphChunkStart = (view: DataView, id: string): number => {
  for (let row = GRAPH_HEADER_SIZE; ; row += GRAPH_CHUNK_ROW_SIZE) {
    const rowId = String.fromCharCode(...new Uint8Array(view.buffer, view.byteOffset + row, 4));
    if (rowId === id) return view.getUint32(row + 8);
    if (view.getUint32(row) === 0) throw new Error(`chunk ${id} not present in fixture`);
  }
};

/**
 * Sets git's GDA2 overflow flag (index 0 into GDO2) on `id`'s entry of the
 * single-file graph — a graph that, without a GDO2 chunk, demands overflow
 * generation data it does not carry.
 */
export async function flagGenerationOverflow(ctx: Context, id: ObjectId): Promise<void> {
  const path = commitGraphPath(ctx.layout.gitDir);
  const bytes = (await ctx.fs.read(path)).slice();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fanout = graphChunkStart(view, 'OIDF');
  const count = view.getUint32(fanout + GRAPH_FANOUT_LAST_BUCKET * 4);
  const oids = graphChunkStart(view, 'OIDL');
  const position = Array.from({ length: count }, (_, at) => at).find(
    (at) =>
      bytesToHex(bytes.subarray(oids + at * GRAPH_OID_SIZE, oids + (at + 1) * GRAPH_OID_SIZE)) ===
      id,
  );
  if (position === undefined) throw new Error(`${id} not present in fixture graph`);
  view.setUint32(graphChunkStart(view, 'GDA2') + position * 4, GENERATION_OVERFLOW_FLAG);
  await ctx.fs.write(path, bytes);
}

const GRAPH_DATE_HIGH_BITS = 0x3;

/**
 * Clears the topological level of the first commit in the graph file at
 * `path`, keeping its committer-date high bits — what a graph written before
 * git computed generation numbers holds.
 */
export async function zeroFirstTopologicalLevel(ctx: Context, path: string): Promise<void> {
  const bytes = (await ctx.fs.read(path)).slice();
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const levelWord = graphChunkStart(view, 'CDAT') + GRAPH_OID_SIZE + 8;
  view.setUint32(levelWord, view.getUint32(levelWord) & GRAPH_DATE_HIGH_BITS);
  await ctx.fs.write(path, bytes);
}

/** As git names a layer: by the checksum it writes as the file's trailer, every base listed in BASE. */
export async function stampTrailer(ctx: Context, bytes: Uint8Array): Promise<ObjectId> {
  const trailerStart = bytes.length - ctx.hashConfig.digestLength;
  const checksum = await ctx.hash.hash(bytes.subarray(0, trailerStart));
  bytes.set(checksum, trailerStart);
  return bytesToHex(checksum) as ObjectId;
}

const NO_BIG_FILE_THRESHOLD = Number.POSITIVE_INFINITY;

/** A store whose only source is the primary, backed by an explicitly built `registry`. */
export const soleSourceStore = (ctx: Context, registry: PackRegistry): ObjectStore => {
  const primary = {
    objectsDir: `${ctx.layout.gitDir}/objects`,
    fs: ctx.fs,
    local: true,
    registry,
  };
  return {
    sources: [primary],
    primary,
    diagnostics: [],
    bigFileThreshold: NO_BIG_FILE_THRESHOLD,
    refresh: () => registry.refresh(),
    reprepare: () => registry.reprepare(),
    dispose: () => registry.dispose(),
  };
};

const NS_PER_SECOND = 1_000_000_000n;

const nanosecondsOf = (ns: bigint | undefined): number =>
  ns === undefined ? 0 : Number(ns % NS_PER_SECOND);

/** The index-entry stat fields a work file's own lstat would have recorded (a stat-clean entry). */
export const recordedStatOf = (
  stat: FileStat,
): Pick<
  IndexEntry,
  | 'ctimeSeconds'
  | 'ctimeNanoseconds'
  | 'mtimeSeconds'
  | 'mtimeNanoseconds'
  | 'uid'
  | 'gid'
  | 'ino'
  | 'fileSize'
> => ({
  ctimeSeconds: Math.floor(stat.ctimeMs / 1000),
  ctimeNanoseconds: nanosecondsOf(stat.ctimeNs),
  mtimeSeconds: Math.floor(stat.mtimeMs / 1000),
  mtimeNanoseconds: nanosecondsOf(stat.mtimeNs),
  uid: stat.uid,
  gid: stat.gid,
  ino: stat.ino,
  fileSize: stat.size,
});
