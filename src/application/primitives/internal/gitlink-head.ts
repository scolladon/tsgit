import { TsgitError } from '../../../domain/error.js';
import { errorDataCode } from '../../../domain/error-data-code.js';
import { decodeEscapingInvalid } from '../../../domain/objects/encoding.js';
import type { FilePath, ObjectId } from '../../../domain/objects/object-id.js';
import {
  gitfileNotARepository,
  gitfileTooLarge,
  notARepository,
} from '../../../domain/repository/error.js';
import { parseCommondir, parseGitfilePointer } from '../../../domain/worktree/gitfile.js';
import { resolveWorktreePath } from '../../../domain/worktree/resolve-path.js';
import type { Context } from '../../../ports/context.js';
import type { FileStat, FileSystem } from '../../../ports/file-system.js';
import type { AlternatePathProbe } from '../../../ports/object-source-access.js';
import { narrowAlternatePathProbe } from '../object-store.js';
import { resolveRefOrMissing } from '../resolve-ref.js';
import type { RealpathOutcome } from './alternate-chain.js';
import { lstatIfReachable, readEscapedUtf8 } from './fs-probes.js';
import { gitPathSyntaxOf } from './git-path-syntax.js';
import { refStorageOf } from './gitlink-ref-storage.js';
import { type HeadFile, seedHeadFile } from './head-file.js';
import { joinPath } from './join-working-tree-path.js';
import { isOpened, isOpenedAsSpelled, takesPathAsLongAs } from './kernel-path.js';
import { realPathOutcomeOf } from './real-path.js';
import { isUsableHead, requireWorkTree } from './repo-state.js';
import { deriveGitlinkContext } from './submodule-context.js';
import { worktreeScopedFs } from './worktree-context.js';

const DOT_GIT = '.git';
const COMMONDIR_FILE = 'commondir';
const OBJECTS_DIR = 'objects';
const SEPARATOR = '/';
// Mirrors git's cap on a gitfile (`read_gitfile_gently`): a larger `.git` file is refused unread.
const MAX_GITFILE_SIZE = 1 << 20;
// git reads a repository's HEAD into a 256-byte buffer, one of which terminates the string.
const HEAD_PREFIX_BYTES = 255;
// git reads a commondir whole and resolves it as a path, so only a file past the gitfile cap is left unnamed.
const COMMONDIR_MAX_BYTES = MAX_GITFILE_SIZE;
// Resolving HEAD reads the whole file, which a ref line cannot outgrow: PATH_MAX for the name plus `ref: `.
const HEAD_REF_LINE_MAX_BYTES = 4096 + 'ref: '.length;
const NUL = 0;
const UNREACHABLE_CODES: ReadonlySet<string> = new Set([
  'FILE_NOT_FOUND',
  'NOT_A_DIRECTORY',
  'PERMISSION_DENIED',
]);

/** How `<path>/.git` reaches the repository: as the directory itself (a link to one included), or as a gitfile git reads. */
export type CheckoutVia = 'directory' | 'gitfile';

/** Why a checkout is broken: its `.git` is a directory, a gitfile that names no valid repository, or a gitfile git cannot parse. */
export type BrokenVia = CheckoutVia | 'unparsed-gitfile';

/** Where a checkout's repository lies on disk, how `.git` reaches it, the path git names it by when it is broken, and the filesystem that reaches it. */
interface Located {
  readonly kind: 'located';
  readonly via: CheckoutVia;
  readonly gitDir: string;
  readonly shown: FilePath;
  readonly fs: FileSystem;
}

/** What <path>/.git leads to: nothing, a repository git refuses to read (named as git names it), a gitfile too large for git to read, or one whose HEAD is read on demand. */
export type GitlinkCheckout =
  | { readonly kind: 'none' }
  | { readonly kind: 'oversized'; readonly shown: FilePath }
  | { readonly kind: 'broken'; readonly via: BrokenVia; readonly shown: FilePath }
  | {
      readonly kind: 'repository';
      readonly via: CheckoutVia;
      readonly head: () => Promise<ObjectId | undefined>;
      readonly context: () => Promise<Context>;
    };

export type Broken = Extract<GitlinkCheckout, { readonly kind: 'broken' }>;
type Oversized = Extract<GitlinkCheckout, { readonly kind: 'oversized' }>;

const broken = (shown: FilePath, via: BrokenVia): Broken => ({ kind: 'broken', via, shown });

/** git names a gitfile that leads to no valid repository apart from a `.git` it cannot recognise as one. */
export const brokenCheckoutRefusal = (checkout: Broken): TsgitError =>
  checkout.via === 'gitfile'
    ? gitfileNotARepository(checkout.shown)
    : notARepository(checkout.shown);

/**
 * The commit checked out at a gitlink, read as git's `resolve_gitlink_ref` does:
 * through `<path>/.git`, a directory, a symlink to one, or a gitfile whose target
 * may lie anywhere (it is only read, never written). `undefined` when nothing is
 * checked out there or the checkout has no commit; a `.git` that leads to no
 * repository refuses, as git dies on it.
 */
export const gitlinkHeadOf = async (
  ctx: Context,
  path: FilePath,
): Promise<ObjectId | undefined> => {
  const checkout = await probeGitlinkCheckout(ctx, path);
  if (checkout.kind === 'broken') throw brokenCheckoutRefusal(checkout);
  if (checkout.kind === 'oversized') throw gitfileTooLarge(checkout.shown);
  if (checkout.kind === 'none') return undefined;
  return checkout.head();
};

/** Classifies `<path>/.git` as data, so a caller decides whether a broken checkout refuses. */
export const probeGitlinkCheckout = async (
  ctx: Context,
  path: FilePath,
): Promise<GitlinkCheckout> => {
  const checkout = joinPath(requireWorkTree(ctx, 'add'), path);
  const located = await locateCheckout(ctx, checkout, path);
  if (located === undefined) return { kind: 'none' };
  if (located.kind === 'broken' || located.kind === 'oversized') return located;
  const { gitDir, via, shown } = located;
  const judged = await judgedRepository(ctx, located);
  if (judged === undefined) return broken(shown, via);
  return repositoryCheckout(ctx, path, { gitDir, via, ...judged });
};

/** Where a git directory keeps what its linked worktrees share, and the filesystem that reads both. */
interface SharedFiles {
  readonly commonDir: string;
  readonly fs: FileSystem;
}

/** git's `is_git_directory`, `commondir` followed; `undefined` for a directory it refuses. */
const judgedRepository = async (
  ctx: Context,
  { gitDir, fs }: Pick<Located, 'gitDir' | 'fs'>,
): Promise<Pick<ReachedRepository, 'commonDir' | 'fs' | 'resolved'> | undefined> => {
  // HEAD is a plain file under either ref backend, so it is judged before the config is read.
  const { judged, resolved } = await boundedHeadFile(fs, gitDir);
  if (!isUsableHead(judged)) return undefined;
  const shared = await sharedFilesOf(ctx, { gitDir, fs });
  if (shared === undefined) return undefined;
  if (!(await holdsObjectsAndRefs(shared.fs, shared.commonDir))) return undefined;
  return { ...shared, resolved };
};

/** What reads the repository in `gitDir`, `undefined` when it holds none. */
export const sharedFilesAt = async (
  ctx: Context,
  gitDir: string,
): Promise<SharedFiles | undefined> =>
  judgedRepository(ctx, { gitDir, fs: worktreeScopedFs(ctx, gitDir) });

interface ReachedRepository {
  readonly gitDir: string;
  readonly via: CheckoutVia;
  readonly commonDir: string;
  readonly fs: FileSystem;
  readonly resolved: HeadFile;
}

/** The repository variant: its context and HEAD are derived on demand, the HEAD from the bytes already read. */
const repositoryCheckout = (
  ctx: Context,
  path: FilePath,
  { gitDir, via, commonDir, fs, resolved }: ReachedRepository,
): GitlinkCheckout => {
  const context = async (): Promise<Context> =>
    deriveGitlinkContext(ctx, gitDir, path, {
      fs,
      commonDir,
      refStorage: await refStorageOf(fs, commonDir),
    });
  const head = async (): Promise<ObjectId | undefined> => {
    const child = await context();
    seedHeadFile(child, resolved);
    return resolveGitlinkHead(child);
  };
  return { kind: 'repository', via, head, context };
};

/**
 * git's `resolve_gitlink_ref` reports a HEAD it cannot read as a plain failure and
 * `add` then keeps the recorded commit; only a `.git` that leads to no repository, or
 * a malformed repository format, dies. Every failure of the resolution itself is
 * therefore "no resolvable HEAD", while anything that is not a tsgit refusal is a bug.
 */
const resolveGitlinkHead = async (child: Context): Promise<ObjectId | undefined> => {
  try {
    return await resolveRefOrMissing(child, 'HEAD');
  } catch (err) {
    if (err instanceof TsgitError) return undefined;
    throw err;
  }
};

/**
 * A linked worktree's admin dir names its common dir — where shared refs and config
 * live — in `commondir`, relative to the admin dir or absolute; the filesystem is
 * widened to reach it. `undefined` for a `commondir` git cannot follow.
 */
const sharedFilesOf = async (
  ctx: Context,
  { gitDir, fs }: Pick<Located, 'gitDir' | 'fs'>,
): Promise<SharedFiles | undefined> => {
  const declared = await commondirBytes(fs, `${gitDir}${SEPARATOR}${COMMONDIR_FILE}`);
  // git reads the file into a buffer and fails on a zero-byte one, unlike a bare newline.
  if (declared?.length === 0) return undefined;
  const value = declared === undefined ? undefined : commondirValue(declared);
  if (value === 'unnameable') return undefined;
  if (value?.kind !== 'ok') return { commonDir: gitDir, fs };
  const place = await placeOf(ctx, gitDir, value.path);
  if (place === undefined) return undefined;
  const commonDir = place.path;
  return { commonDir, fs: worktreeScopedFs(ctx, [gitDir, commonDir]) };
};

/** One byte past the bound tells a path that fits from one that does not, without reading the rest. */
const commondirBytes = async (fs: FileSystem, path: string): Promise<Uint8Array | undefined> => {
  try {
    return await fs.readSlice(path, 0, COMMONDIR_MAX_BYTES + 1);
  } catch (err) {
    if (errorDataCode(err) === 'FILE_NOT_FOUND') return undefined;
    throw err;
  }
};

/**
 * git takes the file as a C string: it ends at the first NUL, and only a newline ending
 * the whole file is trimmed, so one before a NUL stays part of the name. A name emptied
 * by a leading NUL resolves to the admin dir itself, as git's realpath of `<gitdir>/` does.
 */
const commondirValue = (bytes: Uint8Array): ReturnType<typeof parseCommondir> | 'unnameable' => {
  const nul = bytes.indexOf(NUL);
  if (nul !== -1) return { kind: 'ok', path: decodeEscapingInvalid(bytes.subarray(0, nul)) };
  if (bytes.length > COMMONDIR_MAX_BYTES) return 'unnameable';
  return parseCommondir(decodeEscapingInvalid(bytes));
};

interface BoundedHead {
  readonly judged: HeadFile;
  readonly resolved: HeadFile;
}

/**
 * git's `validate_headref` looks at a symlink's text or at the first bytes of the file, never
 * at the rest, yet resolves the ref from the whole file; a file that fills the read bound
 * is too long to name a ref, so it resolves to no commit rather than from the judged prefix.
 */
const boundedHeadFile = async (fs: FileSystem, gitDir: string): Promise<BoundedHead> => {
  const head = `${gitDir}${SEPARATOR}HEAD`;
  try {
    const stat = await fs.lstat(head);
    if (stat.isSymbolicLink) {
      const link: HeadFile = { kind: 'symlink', linkText: await fs.readlink(head) };
      return { judged: link, resolved: link };
    }
    const bytes = await fs.readSlice(head, 0, HEAD_REF_LINE_MAX_BYTES);
    const judged = fileOf(bytes.subarray(0, HEAD_PREFIX_BYTES));
    return { judged, resolved: bytes.length < HEAD_REF_LINE_MAX_BYTES ? fileOf(bytes) : NO_REF };
  } catch (cause) {
    if (cause instanceof TsgitError) {
      const unusable: HeadFile = { kind: 'unusable', cause };
      return { judged: unusable, resolved: unusable };
    }
    throw cause;
  }
};

// An empty HEAD names no ref, so resolving it ends in no commit.
const NO_REF: HeadFile = { kind: 'file', content: '' };

const fileOf = (bytes: Uint8Array): HeadFile => ({
  kind: 'file',
  content: decodeEscapingInvalid(bytes),
});

/** git's `is_git_directory`: `objects` and `refs` directories beside a HEAD it can validate. */
export const isGitDirectory = async (fs: FileSystem, directory: string): Promise<boolean> =>
  (await holdsObjectsAndRefs(fs, directory)) &&
  isUsableHead((await boundedHeadFile(fs, directory)).judged);

/** The `objects` and `refs` directories git's `is_git_directory` looks for. */
const holdsObjectsAndRefs = async (fs: FileSystem, commonDir: string): Promise<boolean> =>
  (await isDirectory(fs, `${commonDir}${SEPARATOR}${OBJECTS_DIR}`)) &&
  (await isDirectory(fs, `${commonDir}${SEPARATOR}refs`));

const isDirectory = async (fs: FileSystem, absolute: string): Promise<boolean> => {
  try {
    return (await fs.stat(absolute)).isDirectory;
  } catch (err) {
    if (err instanceof TsgitError && UNREACHABLE_CODES.has(err.data.code)) return false;
    throw err;
  }
};

const locateCheckout = async (
  ctx: Context,
  checkout: string,
  path: FilePath,
): Promise<Located | Broken | Oversized | undefined> => {
  const dotGit = `${checkout}${SEPARATOR}${DOT_GIT}`;
  // git finds no `.git` beneath a file, wherever on the path the file stands.
  const stat = await lstatIfReachable(ctx.fs, dotGit);
  if (stat === undefined) return undefined;
  if (stat.isDirectory) return directoryCheckout(ctx, checkout, path);
  if (stat.isSymbolicLink) return symlinkCheckout(ctx, checkout, path);
  return gitfileOfSize(ctx, checkout, path, stat);
};

/** git reads a `.git` only when its followed stat is a regular file, and refuses one past its cap without reading it. */
const gitfileOfSize = async (
  ctx: Context,
  checkout: string,
  path: FilePath,
  stat: FileStat,
): Promise<Located | Broken | Oversized | undefined> => {
  if (!stat.isFile) return undefined;
  if (stat.size > MAX_GITFILE_SIZE) return { kind: 'oversized', shown: dotGitShown(path) };
  return gitfileCheckout(ctx, checkout, path);
};

const dotGitShown = (path: FilePath): FilePath => `${path}${SEPARATOR}${DOT_GIT}` as FilePath;

const directoryCheckout = (ctx: Context, checkout: string, path: FilePath): Located => ({
  kind: 'located',
  via: 'directory',
  gitDir: `${checkout}${SEPARATOR}${DOT_GIT}`,
  shown: dotGitShown(path),
  fs: ctx.fs,
});

/**
 * git `stat`s `.git`, so a link to a repository directory is that directory, wherever it
 * lies, and a link to nothing, or one that loops, is no checkout at all; a link to a file is a gitfile.
 */
const symlinkCheckout = async (
  ctx: Context,
  checkout: string,
  path: FilePath,
): Promise<Located | Broken | Oversized | undefined> => {
  const dotGit = `${checkout}${SEPARATOR}${DOT_GIT}`;
  const target = await statOrUnreachable(ctx, dotGit);
  if (target === undefined) return undefined;
  if (target.isDirectory) return linkedCheckout(ctx, checkout, path);
  return gitfileOfSize(ctx, checkout, path, target);
};

/**
 * git's `stat`, links followed wherever they lead: `nothing` for a path that is missing, dangles
 * or ends beneath a file, `blocked` for a loop or an unsearchable target, which the
 * adapters report alike as PERMISSION_DENIED.
 */
export const statFollowed = async (
  ctx: Context,
  path: string,
): Promise<FileStat | 'nothing' | 'blocked'> => {
  try {
    return await metadataOf(ctx, path).stat(path);
  } catch (err) {
    if (!(err instanceof TsgitError && UNREACHABLE_CODES.has(err.data.code))) throw err;
    return err.data.code === 'PERMISSION_DENIED' ? 'blocked' : 'nothing';
  }
};

/** A `.git` link that leads to nothing, or cannot be followed, leaves nothing checked out. */
export const statOrUnreachable = async (
  ctx: Context,
  dotGit: string,
): Promise<FileStat | undefined> => {
  const followed = await statFollowed(ctx, dotGit);
  return typeof followed === 'string' ? undefined : followed;
};

const metadataOf = (ctx: Context, path: string): AlternatePathProbe =>
  ctx.alternatePathProbe?.(path) ?? narrowAlternatePathProbe(ctx.fs);

/** Whether a `..` follows a name, so that the text alone may lead elsewhere than the disk. */
const climbsOutOfAName = (ctx: Context, spelled: string): boolean =>
  gitPathSyntaxOf(ctx)
    .components(spelled)
    .filter((name) => name !== '.')
    .some((name, at, names) => name !== '..' && names[at + 1] === '..');

const absoluteFrom = (ctx: Context, base: string, spelled: string): string =>
  gitPathSyntaxOf(ctx).isAbsolute(spelled) ? spelled : `${base}/${spelled}`;

/** Where a path leads, once the links on its way are followed. */
type Place = Pick<
  Extract<RealpathOutcome, { readonly kind: 'resolved' }>,
  'path' | 'climbsOutOfAFile'
>;

/**
 * git's `strbuf_realpath` of `spelled`, seen from `base`, the links on its way followed;
 * `undefined` where it fails. Where the file system tells nothing of a directory on the way, the
 * text stands, unless it climbs or the host itself refuses it.
 */
const placeOf = async (ctx: Context, base: string, spelled: string): Promise<Place | undefined> => {
  const outcome = await outcomeOrRefusal(ctx, absoluteFrom(ctx, base, spelled));
  if (outcome?.kind === 'resolved') return outcome;
  if (outcome?.reason !== 'PERMISSION_DENIED') return undefined;
  if (climbsOutOfAName(ctx, spelled)) return undefined;
  const text = resolveWorktreePath(base, spelled);
  return (await isRefusedByTheHost(ctx, text)) ? undefined : { path: text };
};

/** Without a probe the adapter may be confined below the root: its refusal is not the host's. */
const isRefusedByTheHost = async (ctx: Context, path: string): Promise<boolean> =>
  ctx.alternatePathProbe !== undefined && !(await isOpened(ctx, path));

/** `undefined` for a real path no system call takes: git fails on it, even where the host opens the text. */
const outcomeOrRefusal = async (
  ctx: Context,
  absolute: string,
): Promise<RealpathOutcome | undefined> => {
  try {
    return await realPathOutcomeOf(ctx, absolute);
  } catch (error) {
    if (error instanceof TsgitError) return undefined;
    throw error;
  }
};

/**
 * The repository a `.git` link leads to. git opens the link through the kernel, so it dies on none:
 * a place that cannot be resolved is no checkout here, never a broken one.
 */
const linkedCheckout = async (
  ctx: Context,
  checkout: string,
  path: FilePath,
): Promise<Located | undefined> => {
  const dotGit = `${checkout}${SEPARATOR}${DOT_GIT}`;
  const target = await metadataOf(ctx, dotGit).readlink(dotGit);
  const place = await placeOf(ctx, checkout, target);
  if (place === undefined) return undefined;
  const gitDir = place.path;
  return {
    kind: 'located',
    via: 'directory',
    gitDir,
    shown: dotGitShown(path),
    fs: worktreeScopedFs(ctx, gitDir),
  };
};

/**
 * The real path of the repository a `gitdir:` line names; `undefined` where the kernel opens none.
 * git asks it for `<gitdir>/objects`, from the superproject's directory, before it resolves the
 * line, so the text is bounded by the host, the links by one lookup, and no `..` climbs out of a file.
 */
const namedRepository = async (
  ctx: Context,
  { checkout, path }: { readonly checkout: string; readonly path: FilePath },
  spelled: string,
): Promise<string | undefined> => {
  const opened = `${absoluteFrom(ctx, path, spelled)}${SEPARATOR}${OBJECTS_DIR}`;
  if (!(await takesPathAsLongAs(ctx.fs, checkout, opened))) return undefined;
  const place = await placeOf(ctx, checkout, spelled);
  if (place === undefined || place.climbsOutOfAFile === true) return undefined;
  if (isTheTextItself(ctx, place.path, { base: checkout, spelled })) return place.path;
  const follows = await isOpenedAsSpelled(ctx, absoluteFrom(ctx, checkout, spelled));
  return follows ? place.path : undefined;
};

/** No link stands on the way: a real path that is the text holds none, and the walk met every name. */
const isTheTextItself = (
  ctx: Context,
  place: string,
  { base, spelled }: { readonly base: string; readonly spelled: string },
): boolean => !climbsOutOfAName(ctx, spelled) && place === resolveWorktreePath(base, spelled);

const gitfileCheckout = async (
  ctx: Context,
  checkout: string,
  path: FilePath,
): Promise<Located | Broken> => {
  const dotGit = dotGitShown(path);
  const text = await readEscapedUtf8(ctx.fs, `${checkout}${SEPARATOR}${DOT_GIT}`);
  const pointer = parseGitfilePointer(text);
  if (pointer.kind !== 'ok') return broken(dotGit, 'unparsed-gitfile');
  const gitDir = await namedRepository(ctx, { checkout, path }, pointer.path);
  if (gitDir === undefined) return broken(dotGit, 'gitfile');
  return {
    kind: 'located',
    via: 'gitfile',
    gitDir,
    shown: dotGit,
    fs: worktreeScopedFs(ctx, gitDir),
  };
};
