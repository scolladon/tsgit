/**
 * Tier-1 `blame` command — line-by-line authorship for a file at a committed
 * revision, faithful to `git blame`. Walks history backwards: for each suspect
 * commit it diffs the file against every parent, passing lines unchanged from a
 * parent down to that parent and keeping lines that differ from all parents at
 * the suspect. Lines surviving to a parentless (root) commit, or differing from
 * every parent, are blamed there.
 *
 * Returns structured data only (denormalized per line): the blamed commit, that
 * line's position in the queried file and in the commit's version, the path the
 * file had there (rename-aware), and the line content. Assembling `git blame`'s
 * `^abc1234 (Author …)` or `--porcelain` text is the caller's concern.
 */
import { splitAgainstParent } from '../../domain/blame/split-blame.js';
import type { BlameEntry } from '../../domain/blame/types.js';
import {
  blameNonCommit,
  invalidOption,
  pathNotInTree,
  worktreeFileAbsent,
} from '../../domain/commands/error.js';
import { BinaryHeap } from '../../domain/commit/binary-heap.js';
import { precedesByArrival, type QueueEntry } from '../../domain/commit/priority-queue.js';
import type { TreeDiff } from '../../domain/diff/diff-change.js';
import { diffPresplitLines, splitLines } from '../../domain/diff/line-diff.js';
import { errorDataCode } from '../../domain/error-data-code.js';
import type { IndexEntry } from '../../domain/git-index/index-entry.js';
import { escapedPathOf } from '../../domain/git-index/index-path-key.js';
import type { CommitData } from '../../domain/objects/commit.js';
import { subjectLine } from '../../domain/objects/commit-message.js';
import { encodeEscaped } from '../../domain/objects/encoding.js';
import { FILE_MODE } from '../../domain/objects/file-mode.js';
import type {
  AuthorIdentity,
  FilePath,
  GitObject,
  ObjectId,
  TreeEntry,
} from '../../domain/objects/index.js';
import { FilePath as FilePathFactory } from '../../domain/objects/object-id.js';
import { validateWorkingTreePathOn } from '../../domain/working-tree-path.js';
import type { Context } from '../../ports/context.js';
import { detectSimilarityRenames } from '../primitives/detect-similarity-renames.js';
import { diffTrees } from '../primitives/diff-trees.js';
import { convertToGit } from '../primitives/internal/convert-blob.js';
import { assertOperationalRepositoryWithDiffConfig } from '../primitives/internal/diff-config-gate.js';
import { readDiffFlag } from '../primitives/internal/diff-flags.js';
import { indexRuleEntries } from '../primitives/internal/index-rule-entries.js';
import { joinPath } from '../primitives/internal/join-working-tree-path.js';
import { type PeelOutcome, peelChain, tagHop } from '../primitives/internal/peel-chain.js';
import { buildCheckinAttributeProvider } from '../primitives/internal/read-gitattributes.js';
import {
  descendMatchingTreeChain,
  findTreeEntryChain,
  type TreeChainDescent,
} from '../primitives/internal/resolve-tree-path.js';
import { readBlob } from '../primitives/read-blob.js';
import { readIndex } from '../primitives/read-index.js';
import { readObject } from '../primitives/read-object.js';
import { readEolSettings, resolveConversion } from '../primitives/resolve-conversion.js';
import {
  readRevisionObject,
  refusingObjectReadFault,
  resolveCommitIsh,
  resolveCommitIshObject,
} from './internal/commit-ish.js';
import { readCommitData } from './internal/history-rewrite.js';
import { requireWorkTree } from './internal/repo-state.js';

export interface BlameOptions {
  /** Commit-ish to blame as-of (default: HEAD). Mutually exclusive with `worktree`. */
  readonly rev?: string;
  /**
   * Blame the working-tree content instead of a committed revision (git's bare
   * `git blame <file>`): lines matching the committed history blame to their real
   * commits, uncommitted lines to the "Not Committed Yet" pseudo-commit
   * (`committed: false`). Mutually exclusive with `rev`; requires a working tree.
   */
  readonly worktree?: boolean;
  /**
   * Restrict the reported lines to a 1-based inclusive `[start, end]` window over
   * the final file (git's `-L`). `end` past the last line is clamped and inverted
   * bounds are swapped (as git does); a start below 1, a start past the last
   * line, or a non-integer bound refuse.
   */
  readonly range?: { readonly start: number; readonly end: number };
}

/** Fields shared by every blamed line, committed or not. */
export interface BlameLineBase {
  /** 1-based line number in the queried file. */
  readonly finalLine: number;
  /** 1-based line number in the originating blob (the queried-file position for an uncommitted line). */
  readonly sourceLine: number;
  /** Path the file had in the originating version — rename-aware. */
  readonly sourcePath: FilePath;
  /** Where the committed base lives; absent for a staged-new file (not in HEAD). */
  readonly previous?: { readonly commit: ObjectId; readonly path: FilePath };
  /** The line's bytes (newline-terminated except a final line without a trailing LF). */
  readonly content: Uint8Array;
}

/** A line blamed to a real commit. */
export interface CommittedBlameLine extends BlameLineBase {
  readonly committed: true;
  /** Commit this line is blamed to. */
  readonly commit: ObjectId;
  readonly author: AuthorIdentity;
  readonly committer: AuthorIdentity;
  /** Commit subject (first message line). */
  readonly summary: string;
  /** Blamed commit is a root (no parents). */
  readonly boundary: boolean;
}

/**
 * A line not yet committed — git's zero-oid "Not Committed Yet" pseudo-commit.
 * The library emits none of git's fabricated oid / identity / timestamp / summary
 * (those are the caller's to render); `committed: false` losslessly signals it.
 */
export interface UncommittedBlameLine extends BlameLineBase {
  readonly committed: false;
}

export type BlameLine = CommittedBlameLine | UncommittedBlameLine;

export interface BlameResult {
  /** The queried path (final name). */
  readonly path: FilePath;
  readonly lines: ReadonlyArray<BlameLine>;
}

/**
 * A suspect (commit, path) with the lines still blamed on it. `lines` is the
 * blob split once and carried forward — a TREESAME hop reuses the same
 * array, and a changed hop reuses the diff's own split rather than
 * re-splitting; no raw blob bytes are kept once `lines` exists, since every
 * consumer (the diff, finalization) reads lines, never bytes. `oidChain` is
 * `[rootTree, subtree…, blob]` for `path` in `commit`, letting an ancestor's
 * resolution stop at the first level whose oid matches (git's
 * content-addressing: an equal oid means byte-identical content below it).
 * `commitData` is this suspect's own commit, already read by whoever
 * discovered it — never re-read when the suspect is processed.
 */
interface Suspect {
  readonly commit: ObjectId;
  readonly path: FilePath;
  /** `path.split('/')`, computed once at schedule time — every parent this
   *  suspect is resolved against (one per generation on a linear history,
   *  more on a merge) reuses it instead of re-splitting the same path. */
  readonly pathSegments: ReadonlyArray<string>;
  readonly blobId: ObjectId;
  readonly entries: ReadonlyArray<BlameEntry>;
  readonly lines: ReadonlyArray<Uint8Array>;
  /** `lines`' per-line hash, when a previous hop already computed it — this
   *  suspect's blob was that hop's freshly-read parent side, and `lines` is
   *  literally that hop's `diff.oursLines`. Undefined for a just-seeded
   *  suspect, whose lines have never been hashed. Handed to the next hop's
   *  diff as the child-side precomputed hash, so a blob walked across many
   *  hops (and, on a merge, across several parents of the same suspect) is
   *  hashed once, not once per hop or parent it appears in. */
  readonly hashes?: Uint32Array | undefined;
  readonly oidChain: ReadonlyArray<ObjectId>;
  readonly commitData: CommitData;
}

type ScheduledSuspect = QueueEntry<Suspect> & { readonly arrival: number };

interface Scoreboard {
  readonly ctx: Context;
  readonly queue: BinaryHeap<ScheduledSuspect>;
  readonly finalized: BlameLine[];
  /** `diff.indentHeuristic`, read once for every hop. */
  readonly indentHeuristic: boolean;
  /** Next arrival ticket; advanced in place, once per scheduled suspect. */
  arrivals: number;
}

const DEFAULT_REV = 'HEAD';

export const blame = async (
  ctx: Context,
  path: string,
  opts: BlameOptions = {},
): Promise<BlameResult> => {
  await assertOperationalRepositoryWithDiffConfig(ctx, { diff: 'blame' });
  const filePath = FilePathFactory.from(path);
  const board: Scoreboard = {
    ctx,
    queue: new BinaryHeap<ScheduledSuspect>(precedesByArrival),
    finalized: [],
    indentHeuristic: await readDiffFlag(ctx, ['indentHeuristic'], true),
    arrivals: 0,
  };
  if (opts.worktree === true) {
    if (opts.rev !== undefined) {
      throw invalidOption('worktree', 'cannot combine with a revision');
    }
    if (ctx.layout.bare) {
      // git blames HEAD instead of refusing when there is no work tree to
      // consult — blame is keyed on `is_bare_repository()`, not work-tree
      // presence (unlike the worktree-less-non-bare shape below, which
      // `requireWorkTree` still refuses).
      await seed(
        board,
        await resolveCommitIsh(ctx, DEFAULT_REV),
        filePath,
        DEFAULT_REV,
        opts.range,
      );
    } else {
      await seedWorkingTree(board, requireWorkTree(ctx, 'blame'), filePath, opts.range);
    }
  } else {
    const rev = opts.rev ?? DEFAULT_REV;
    await seed(board, await resolveBlameTarget(ctx, rev), filePath, rev, opts.range);
  }
  await walk(board);
  const lines = [...board.finalized].sort((a, b) => a.finalLine - b.finalLine);
  return { path: filePath, lines };
};

/**
 * git's `lookup_commit_reference` for a blame revision: the named object must read
 * (`bad object`), and what it peels to must be a commit (`Non commit`): a chain that
 * stops reading past the first hop, a tag of a tree and a bare tree all fail that.
 */
const resolveBlameTarget = async (ctx: Context, revision: string): Promise<ObjectId> => {
  const named = await resolveCommitIshObject(ctx, revision);
  await readRevisionObject(ctx, named, revision);
  const peeled = await peelBlameTarget(ctx, named, revision);
  if (peeled.result.type !== 'commit') throw blameNonCommit(revision);
  return peeled.id;
};

const peelBlameTarget = (
  ctx: Context,
  named: ObjectId,
  revision: string,
): Promise<PeelOutcome<GitObject>> =>
  refusingObjectReadFault(
    () => peelChain(ctx, named, readObject, tagHop),
    () => blameNonCommit(revision),
  );

/** `path` split into its `/`-separated segments, for the tree descent below. */
const pathSegments = (path: FilePath): ReadonlyArray<string> => path.split('/');

/** DIRECTORY and GITLINK leaves are not blameable — the same filter `blobTreeEntry` used to apply. */
const isBlameableEntry = (entry: TreeEntry): boolean =>
  entry.mode !== FILE_MODE.DIRECTORY && entry.mode !== FILE_MODE.GITLINK;

/**
 * Seed the working-tree pseudo-commit (git's bare `git blame <file>`). Resolves
 * HEAD first (an unborn HEAD refuses here, as git does), reads the working file,
 * then diffs it against HEAD's blob: lines common with HEAD enter the committed
 * walk; lines that differ (or the whole file when the path is staged-new) finalize
 * as uncommitted. A path absent from both HEAD and the index is untracked → refuse.
 */
const seedWorkingTree = async (
  sb: Scoreboard,
  workDir: string,
  path: FilePath,
  range: BlameOptions['range'],
): Promise<void> => {
  // Worktree mode reads the file from disk, so the path is constrained to the
  // repository (rejects `..`, absolute paths, and `.git`) before any FS access —
  // committed-rev mode is unaffected (it resolves paths through the object tree).
  validateWorkingTreePathOn(path, sb.ctx);
  const head = await resolveCommitIsh(sb.ctx, DEFAULT_REV);
  const data = await readCommitData(sb.ctx, head);
  const index = await readIndex(sb.ctx);
  const workingBlob = await readWorkingFile(sb.ctx, workDir, path, index.entries);
  const workingLines = splitLines(workingBlob);
  const window = resolveLineWindow(workingLines.length, range);
  if (window === undefined) return;
  const whole: ReadonlyArray<BlameEntry> = [seedEntry(window)];
  const segments = pathSegments(path);
  const resolved = await findTreeEntryChain(sb.ctx, data.tree, segments);
  if (resolved !== undefined && isBlameableEntry(resolved.entry)) {
    const headContent = (await readBlob(sb.ctx, resolved.entry.id)).content;
    const diff = diffPresplitLines(splitLines(headContent), workingLines, {
      indentHeuristic: sb.indentHeuristic,
    });
    const { passed, kept } = splitAgainstParent(whole, diff);
    schedule(sb, {
      commit: head,
      path,
      pathSegments: segments,
      blobId: resolved.entry.id,
      entries: passed,
      lines: diff.oursLines,
      hashes: diff.oursHashes,
      oidChain: resolved.oidChain,
      commitData: data,
    });
    finalizeUncommitted(sb, path, workingLines, kept, { commit: head, path });
    return;
  }
  if (index.entries.some((entry) => escapedPathOf(entry) === path)) {
    finalizeUncommitted(sb, path, workingLines, whole, undefined);
    return;
  }
  throw pathNotInTree(DEFAULT_REV, path);
};

/**
 * Read the working-tree file as git compares it (`fake_working_tree_commit`): a
 * symlink is its target, a regular file is converted to its stored form against
 * the stage-0 index entry. Absent → refuse like git's `Cannot lstat`.
 */
const readWorkingFile = async (
  ctx: Context,
  workDir: string,
  path: FilePath,
  indexEntries: ReadonlyArray<IndexEntry>,
): Promise<Uint8Array> => {
  const absPath = joinPath(workDir, path);
  const stat = await ctx.fs.lstat(absPath).catch(() => undefined);
  if (stat === undefined) throw worktreeFileAbsent(path);
  if (stat.isSymbolicLink) return encodeEscaped(await ctx.fs.readlink(absPath));
  return convertWorkingBytes(ctx, path, await ctx.fs.read(absPath), indexEntries);
};

const convertWorkingBytes = async (
  ctx: Context,
  path: FilePath,
  bytes: Uint8Array,
  indexEntries: ReadonlyArray<IndexEntry>,
): Promise<Uint8Array> => {
  const settings = await readEolSettings(ctx);
  const provider = await buildCheckinAttributeProvider(ctx);
  const conversion = await resolveConversion(ctx, provider, path, settings);
  const staged = indexEntries.filter((entry) => escapedPathOf(entry) === path);
  const indexBlob = indexRuleEntries(staged)[0]?.id;
  const converted = await convertToGit(ctx, {
    path,
    bytes,
    conversion,
    route: 'compare',
    settings,
    ...(indexBlob !== undefined && { indexBlob }),
  });
  return converted.bytes;
};

/** Finalize lines to the zero-oid "Not Committed Yet" pseudo-commit (`committed: false`). */
const finalizeUncommitted = (
  sb: Scoreboard,
  path: FilePath,
  lines: ReadonlyArray<Uint8Array>,
  entries: ReadonlyArray<BlameEntry>,
  previous: BlameLine['previous'],
): void => {
  for (const entry of entries) {
    for (const offset of offsets(entry.count)) {
      sb.finalized.push({ committed: false, ...baseLine(entry, offset, lines, path, previous) });
    }
  }
};

/** A resolved 1-based inclusive `[start, last]` line window, `last` already clamped to the file. */
interface LineWindow {
  readonly start: number;
  readonly last: number;
}

/**
 * Resolve the queried file's line count and an optional `-L` range into the
 * window to seed, in git's own check order (`builtin/blame.c` `cmd_blame`,
 * `line-range.c` `parse_loc`/`parse_range_arg`): each bound must be a positive
 * integer (start first, then end), inverted bounds are swapped rather than
 * refused, a start beyond the file's line count refuses, and an end beyond it
 * is clamped. No range over an empty file seeds nothing (`undefined`); every
 * other empty-file shape refuses through the bound checks above.
 */
const resolveLineWindow = (
  lineCount: number,
  range: BlameOptions['range'],
): LineWindow | undefined => {
  if (range === undefined) return lineCount === 0 ? undefined : { start: 1, last: lineCount };
  const { start, end } = range;
  if (!Number.isInteger(start) || !Number.isInteger(end)) {
    throw invalidOption('-L', 'line numbers must be integers');
  }
  if (start < 1) throw invalidOption('-L', `invalid line number: ${start}`);
  if (end < 1) throw invalidOption('-L', `invalid line number: ${end}`);
  const [bottom, top] = end < start ? [end, start] : [start, end];
  if (bottom > lineCount) throw invalidOption('-L', `file has only ${lineCount} lines`);
  return { start: bottom, last: Math.min(top, lineCount) };
};

/** The single `BlameEntry` a resolved window seeds — the queried file's own numbering, before any parent walk. */
const seedEntry = (window: LineWindow): BlameEntry => ({
  finalStart: window.start - 1,
  count: window.last - window.start + 1,
  sourceStart: window.start - 1,
});

const seed = async (
  sb: Scoreboard,
  commit: ObjectId,
  path: FilePath,
  rev: string,
  range: BlameOptions['range'],
): Promise<void> => {
  const data = await readCommitData(sb.ctx, commit);
  const segments = pathSegments(path);
  const resolved = await findTreeEntryChain(sb.ctx, data.tree, segments);
  if (resolved === undefined || !isBlameableEntry(resolved.entry)) throw pathNotInTree(rev, path);
  const blob = (await readBlob(sb.ctx, resolved.entry.id)).content;
  const lines = splitLines(blob);
  const window = resolveLineWindow(lines.length, range);
  if (window === undefined) return;
  schedule(sb, {
    commit,
    path,
    pathSegments: segments,
    blobId: resolved.entry.id,
    entries: [seedEntry(window)],
    lines,
    oidChain: resolved.oidChain,
    commitData: data,
  });
};

const walk = async (sb: Scoreboard): Promise<void> => {
  while (sb.queue.size() > 0) {
    const { value } = sb.queue.pop() as ScheduledSuspect;
    await processSuspect(sb, value);
  }
};

const processSuspect = async (sb: Scoreboard, suspect: Suspect): Promise<void> => {
  let remaining = suspect.entries;
  let previous: BlameLine['previous'];
  for (const parent of suspect.commitData.parents) {
    const resolved = await resolveInParent(sb.ctx, parent, suspect.commitData.tree, suspect);
    if (resolved === undefined) continue;
    previous ??= { commit: parent, path: resolved.sourcePath };
    remaining = applyParentResolution(sb, suspect, parent, resolved, remaining);
    // Stryker disable next-line ConditionalExpression: equivalent — dropping the break only descends more ancestors with an empty remaining; splitAgainstParent([], anyDiff) and schedule(…, []) are no-ops on an empty entry list, so the scoreboard ends up byte-identical either way, timing-only
    if (remaining.length === 0) break;
  }
  finalize(sb, suspect, remaining, previous);
};

/** Apply one resolved parent to the still-open lines: pass-through on TREESAME, diff otherwise. */
const applyParentResolution = (
  sb: Scoreboard,
  suspect: Suspect,
  parent: ObjectId,
  resolved: ResolvedParent,
  remaining: ReadonlyArray<BlameEntry>,
): ReadonlyArray<BlameEntry> => {
  if (resolved.kind === 'treesame') {
    schedule(sb, {
      commit: parent,
      path: resolved.sourcePath,
      pathSegments: resolved.pathSegments,
      blobId: suspect.blobId,
      entries: remaining,
      lines: suspect.lines,
      hashes: suspect.hashes,
      oidChain: resolved.oidChain,
      commitData: resolved.commitData,
    });
    return [];
  }
  // `suspect.lines` is already split (carried from whoever scheduled this
  // suspect); only `resolved.blob` — freshly read this hop — needs it.
  // `suspect.hashes`, when present, is that same carry: the previous hop
  // already hashed these exact lines as ITS parent side, so this hop's
  // child side is handed that array instead of re-hashing it.
  const diff = diffPresplitLines(
    splitLines(resolved.blob),
    suspect.lines,
    { indentHeuristic: sb.indentHeuristic },
    { theirs: suspect.hashes },
  );
  const { passed, kept } = splitAgainstParent(remaining, diff);
  schedule(sb, {
    commit: parent,
    path: resolved.sourcePath,
    pathSegments: resolved.pathSegments,
    blobId: resolved.blobId,
    entries: passed,
    lines: diff.oursLines,
    hashes: diff.oursHashes,
    oidChain: resolved.oidChain,
    commitData: resolved.commitData,
  });
  return kept;
};

const finalize = (
  sb: Scoreboard,
  suspect: Suspect,
  entries: ReadonlyArray<BlameEntry>,
  previous: BlameLine['previous'],
): void => {
  const data = suspect.commitData;
  const boundary = data.parents.length === 0;
  const summary = subjectLine(data.message);
  for (const entry of entries) {
    for (const offset of offsets(entry.count)) {
      sb.finalized.push({
        committed: true,
        commit: suspect.commit,
        author: data.author,
        committer: data.committer,
        summary,
        boundary,
        ...baseLine(entry, offset, suspect.lines, suspect.path, previous),
      });
    }
  }
};

/** The fields every blamed line shares, for one entry's offset (committed or not). */
const baseLine = (
  entry: BlameEntry,
  offset: number,
  lines: ReadonlyArray<Uint8Array>,
  sourcePath: FilePath,
  previous: BlameLine['previous'],
): BlameLineBase => ({
  finalLine: entry.finalStart + offset + 1,
  sourceLine: entry.sourceStart + offset + 1,
  sourcePath,
  ...(previous !== undefined ? { previous } : {}),
  // A copy, not the split's subarray VIEW — `sb.finalized` lives for the
  // whole blame run, so one surviving line would otherwise pin its commit's
  // entire inflated blob buffer for the run's duration.
  content: (lines[entry.sourceStart + offset] as Uint8Array).slice(),
});

/** `[0, 1, …, count-1]` — a range with no mutable index to invert into a hang. */
const offsets = (count: number): ReadonlyArray<number> =>
  Array.from({ length: count }, (_, index) => index);

type ResolvedParent =
  | {
      readonly kind: 'treesame';
      readonly sourcePath: FilePath;
      readonly pathSegments: ReadonlyArray<string>;
      readonly commitData: CommitData;
      readonly oidChain: ReadonlyArray<ObjectId>;
    }
  | {
      readonly kind: 'changed';
      readonly blob: Uint8Array;
      readonly blobId: ObjectId;
      readonly sourcePath: FilePath;
      readonly pathSegments: ReadonlyArray<string>;
      readonly oidChain: ReadonlyArray<ObjectId>;
      readonly commitData: CommitData;
    };

/** Why git's `repo_parse_commit` fails on `parent`, for the failures `pass_blame` steps over. */
const UNPARSABLE_PARENT: ReadonlyMap<string | undefined, (parent: ObjectId) => string> = new Map([
  ['OBJECT_NOT_FOUND', (parent: ObjectId) => `Could not read ${parent}`],
  ['UNEXPECTED_OBJECT_TYPE', (parent: ObjectId) => `Object ${parent} not a commit`],
]);

/**
 * git's `pass_blame` skips a parent it cannot parse — reporting why — and
 * leaves the lines with the child; any other failure still refuses.
 */
const readParentData = async (ctx: Context, parent: ObjectId): Promise<CommitData | undefined> => {
  try {
    return await readCommitData(ctx, parent);
  } catch (error) {
    const reason = UNPARSABLE_PARENT.get(errorDataCode(error));
    if (reason === undefined) throw error;
    ctx.logger?.warn?.(reason(parent), { id: parent });
    return undefined;
  }
};

/**
 * Resolve the suspect's path in one parent. The per-level oid chain is
 * compared to the suspect's BEFORE any blob is read: a match at any level
 * means the parent's content from there down is byte-identical to the
 * child's (git's content-addressing), so the diff would be a no-op — that
 * TREESAME case skips every remaining tree read and the diff entirely
 * (`kind: 'treesame'`). A changed or renamed path reads the parent blob and
 * returns it (`kind: 'changed'`), carrying its own oid chain forward for the
 * next generation.
 */
const resolveInParent = async (
  ctx: Context,
  parent: ObjectId,
  childTree: ObjectId,
  suspect: Suspect,
): Promise<ResolvedParent | undefined> => {
  const commitData = await readParentData(ctx, parent);
  if (commitData === undefined) return undefined;
  const resolution = await descendMatchingTreeChain(
    ctx,
    commitData.tree,
    suspect.pathSegments,
    suspect.oidChain,
  );
  if (resolution?.kind === 'treesame') {
    return {
      kind: 'treesame',
      sourcePath: suspect.path,
      pathSegments: suspect.pathSegments,
      commitData,
      oidChain: resolution.oidChain,
    };
  }
  if (resolution?.kind === 'changed' && isBlameableEntry(resolution.entry)) {
    const blob = (await readBlob(ctx, resolution.entry.id)).content;
    return {
      kind: 'changed',
      blob,
      blobId: resolution.entry.id,
      sourcePath: suspect.path,
      pathSegments: suspect.pathSegments,
      oidChain: resolution.oidChain,
      commitData,
    };
  }
  const renamed = await renamedSource(ctx, commitData.tree, childTree, suspect.path);
  if (renamed === undefined) return undefined;
  const blob = (await readBlob(ctx, renamed.chain.entry.id)).content;
  return {
    kind: 'changed',
    blob,
    blobId: renamed.chain.entry.id,
    sourcePath: renamed.sourcePath,
    pathSegments: renamed.pathSegments,
    oidChain: renamed.chain.oidChain,
    commitData,
  };
};

/**
 * Keep every delete plus the one add landing on `path` — git blame's
 * `single_follow` (`blame.c` `find_rename`) registers the blamed path as the
 * only rename destination, so sibling adds in the commit never compete for
 * the source.
 */
const singleFollowDiff = (diff: TreeDiff, path: FilePath): TreeDiff => ({
  changes: diff.changes.filter(
    (change) => change.type === 'delete' || (change.type === 'add' && change.newPath === path),
  ),
});

/**
 * When `path` is absent from the parent, locate the file it was renamed from
 * and its chain in ONE descent — not `diffTrees` followed by a second,
 * independent re-descent for the same path. `path` is the only rename
 * destination considered (`singleFollowDiff`), so a pure `git mv` and a
 * rename-with-edit in the same commit are both followed, and unrelated adds
 * in the commit never compete for the source.
 */
const renamedSource = async (
  ctx: Context,
  parentTree: ObjectId,
  childTree: ObjectId,
  path: FilePath,
): Promise<
  | {
      readonly sourcePath: FilePath;
      readonly pathSegments: ReadonlyArray<string>;
      readonly chain: TreeChainDescent;
    }
  | undefined
> => {
  const diff = await diffTrees(ctx, parentTree, childTree, { recursive: true });
  const { changes } = await detectSimilarityRenames(ctx, singleFollowDiff(diff, path));
  for (const change of changes) {
    if (change.type === 'rename' && change.newPath === path) {
      const segments = pathSegments(change.oldPath);
      const chain = await findTreeEntryChain(ctx, parentTree, segments);
      // Stryker disable next-line ConditionalExpression: equivalent — diffTrees
      // just confirmed change.oldPath resolves to change.oldId inside this exact
      // parentTree; re-descending the identical path from the identical root
      // cannot fail, so this guard is unreachable, not a real fallback
      if (chain === undefined) return undefined;
      return { sourcePath: change.oldPath, pathSegments: segments, chain };
    }
  }
  return undefined;
};

/** Queue a suspect for the lines now blamed on it: newest commit date pops
 *  first, equal dates in scheduling order (git's `prio_queue` insertion order). */
const schedule = (sb: Scoreboard, suspect: Suspect): void => {
  // Stryker disable next-line ConditionalExpression: equivalent — an empty entry list would enqueue a suspect that finalizes no lines; the guard only avoids needlessly walking ancestors, so output is identical
  if (suspect.entries.length === 0) return;
  sb.queue.push({
    oid: suspect.commit,
    date: suspect.commitData.committer.timestamp,
    arrival: sb.arrivals,
    value: suspect,
  });
  sb.arrivals += 1;
};
