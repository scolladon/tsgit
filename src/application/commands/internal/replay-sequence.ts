/**
 * The replay machinery `cherry-pick` and `revert` share. Both replay each
 * commit as a 3-way merge onto HEAD through `applyMergeToWorktree`, stop on a
 * conflict or an empty change with git's sequencer state, and resume, skip or
 * abort that state the same way; a {@link ReplayCommand} carries what differs —
 * which trees play base and theirs, the conflict labels, the todo verb, the
 * stop-head file and the refusals.
 */
import {
  noOperationInProgress,
  nothingToSkip,
  operationInProgress,
  workingTreeDirty,
} from '../../../domain/commands/error.js';
import { TsgitError, type TsgitErrorData, unsupportedOperation } from '../../../domain/error.js';
import type { GitIndex } from '../../../domain/git-index/index.js';
import { viewOfEscaped } from '../../../domain/git-index/index-path-key.js';
import type { ConflictType, MergeConflict, MergeLabels } from '../../../domain/merge/index.js';
import type { CommitData } from '../../../domain/objects/commit.js';
import { replaySubject, subjectLine } from '../../../domain/objects/commit-message.js';
import type { AuthorIdentity, FilePath, ObjectId, RefName } from '../../../domain/objects/index.js';
import type { TodoCommand } from '../../../domain/sequencer/index.js';
import {
  CHERRY_PICK,
  type PendingOperation,
  REVERT,
} from '../../../domain/sequencer/operation-labels.js';
import type { Context } from '../../../ports/context.js';
import {
  abbreviateAll,
  abbreviationOf,
  type KnownAbbreviations,
} from '../../primitives/abbreviate-object-id.js';
import {
  type ApplyMergeInput,
  type ApplyMergeResult,
  applyMergeToWorktree,
} from '../../primitives/apply-merge-to-worktree.js';
import { createCommit } from '../../primitives/create-commit.js';
import { removeAutoMerge } from '../../primitives/internal/auto-merge-ref.js';
import { assertDiffConfigValid } from '../../primitives/internal/diff-config-gate.js';
import { acquireIndexLock, type IndexLock } from '../../primitives/internal/index-lock.js';
import {
  assertNoRefusingMarker,
  readHeadRaw,
  requireWorkTree,
} from '../../primitives/internal/repo-state.js';
import { withCause } from '../../primitives/internal/stage-temp-file.js';
import { assertEverySourceLoadable } from '../../primitives/object-store.js';
import { readIndex } from '../../primitives/read-index.js';
import { resolveRef } from '../../primitives/resolve-ref.js';
import { synthesizeTreeFromIndex } from '../../primitives/synthesize-tree-from-index.js';
import { updateRef } from '../../primitives/update-ref.js';
import { abortSequencerReset, skipSequencerReset } from './abort-sequencer-reset.js';
import { clearCherryPickHead } from './cherry-pick-state.js';
import { assertCleanIndex, assertNoUnmergedEntries } from './clean-work-tree.js';
import { sanitizeMessage, stripComments } from './commit-message.js';
import { resolveCurrentIdentity } from './current-identity.js';
import {
  readCommitData,
  requireSymbolicHead,
  resolveHeadCommit,
  treeOf,
} from './history-rewrite.js';
import { clearMergeMsg, readMergeMsg } from './merge-state.js';
import { refreshIndexIfChanged } from './refresh-index.js';
import {
  isSequence,
  resolveSequencerRevisions,
  type SequencerRevisions,
} from './sequencer-revisions.js';
import {
  clearSequencer,
  type ResolvedTodoEntry,
  readAbortSafety,
  readSequencerHead,
  readSequencerTodo,
  readTodoLines,
  type SequencerOpts,
  writeAbortSafety,
  writeSequencerHead,
  writeSequencerOpts,
  writeSequencerTodo,
} from './sequencer-state.js';
import { writeIndexCacheTree } from './write-index-cache-tree.js';

/** The literal `HEAD`: a replay refuses a detached HEAD, so it always names the branch. */
export const HEAD: RefName = 'HEAD' as RefName;

/** The trees a replay merge takes from the commit it replays. */
export interface MergeSides {
  readonly baseTree: ObjectId | undefined;
  readonly theirsTree: ObjectId;
}

/** What one replay command (`cherry-pick`, `revert`) brings to the shared machinery. */
export interface ReplayCommand {
  readonly operation: PendingOperation;
  /** The verb a sequencer todo line records. */
  readonly todoCommand: TodoCommand;
  /** Refusal for a run started on a detached HEAD. */
  readonly detachedRefusal: string;
  /** The stop marker (`CHERRY_PICK_HEAD`, `REVERT_HEAD`) a conflicted replay leaves. */
  readonly readStopHead: (ctx: Context) => Promise<ObjectId | undefined>;
  readonly clearStopHead: (ctx: Context) => Promise<void>;
  /** Refusal for a merge commit, which needs a chosen mainline (`-m`). */
  readonly refuseMerge: (source: ObjectId) => TsgitError;
  readonly mergeSides: (ctx: Context, cData: CommitData) => Promise<MergeSides>;
  readonly labels: (abbrev: string, subject: string) => MergeLabels;
  /** The message git builds before it merges; it can refuse on the config. */
  readonly draft: (
    ctx: Context,
    source: ObjectId,
    cData: CommitData,
    opts: SequencerOpts,
  ) => Promise<string>;
  /**
   * What a `--no-commit` replay leaves for the next command: the draft message (with
   * the conflicted paths when it stopped) and, for a revert, the stop marker.
   */
  readonly writeNoCommitMarkers: (
    ctx: Context,
    replayed: Replayed,
    conflicts: ReadonlyArray<MergeConflict> | undefined,
    opts: SequencerOpts,
  ) => Promise<void>;
}

export interface ReplayConflict {
  readonly path: FilePath;
  readonly type: ConflictType;
}

export interface ReplayedCommit {
  readonly source: ObjectId;
  readonly created: ObjectId;
}

/** The stop a replay run surfaces: a conflict to resolve or an empty change. */
export type ReplayStop =
  | {
      readonly kind: 'conflict';
      readonly commit: ObjectId;
      readonly conflicts: ReadonlyArray<ReplayConflict>;
      readonly remaining: number;
    }
  | { readonly kind: 'empty'; readonly commit: ObjectId; readonly remaining: number };

export type NoCommitResult =
  | { readonly kind: 'no-commit'; readonly sources: ReadonlyArray<ObjectId> }
  | Extract<ReplayStop, { readonly kind: 'conflict' }>;

/** A merge commit (≥2 parents) cannot be replayed without a chosen mainline (`-m`). */
const isMergeCommit = (cData: CommitData): boolean => cData.parents.length >= 2;

export const toConflictList = (
  conflicts: ReadonlyArray<MergeConflict>,
): ReadonlyArray<ReplayConflict> =>
  conflicts.map((c) => ({ path: viewOfEscaped(c.path), type: c.type }));

/**
 * A fresh run's pre-flight (after the caller's operational-tier check): a work
 * tree, no rebase in progress, every source loadable, an attached HEAD on a born
 * branch, and no sequencer for a sequence. Returns HEAD's commit and the resolved revisions.
 */
export const openReplayRun = async (
  ctx: Context,
  command: ReplayCommand,
  commits: ReadonlyArray<string>,
): Promise<{ readonly ourId: ObjectId; readonly revisions: SequencerRevisions }> => {
  requireWorkTree(ctx, command.operation);
  await assertNoRefusingMarker(ctx, 'replay');
  await assertEverySourceLoadable(ctx);
  const head = await readHeadRaw(ctx);
  if (head.kind !== 'symbolic')
    throw unsupportedOperation(command.operation, command.detachedRefusal);
  const ourId = await resolveHeadCommit(ctx, head.target);
  const revisions = await resolveSequencerRevisions(ctx, commits);
  await refreshIndexIfChanged(ctx);
  if (isSequence(commits, revisions)) await assertNoSequenceInProgress(ctx);
  return { ourId, revisions };
};

/** git's committed pick removes a leftover CHERRY_PICK_HEAD and MERGE_MSG, whichever command left them. */
const clearPickStopState = async (ctx: Context): Promise<void> => {
  await clearCherryPickHead(ctx);
  await clearMergeMsg(ctx);
};

/** git's `update_abort_safety_file`: HEAD goes to abort-safety when a sequencer directory exists, else nothing. */
export const touchAbortSafety = async (ctx: Context, head: ObjectId): Promise<void> => {
  if (await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer`)) await writeAbortSafety(ctx, head);
};

/** git moves a sequencer's abort-safety to each commit a single run makes beside a sequencer it did not write. */
export const advanceAbortSafety = async (
  ctx: Context,
  seq: SequenceState,
  head: ObjectId,
): Promise<void> => {
  if (seq.multiPick) return;
  await touchAbortSafety(ctx, head);
};

const operationOf = (command: TodoCommand): PendingOperation =>
  command === 'revert' ? REVERT : CHERRY_PICK;

/** git's `create_seq_dir`: a new sequence refuses while `sequencer/todo` names a command. */
const assertNoSequenceInProgress = async (ctx: Context): Promise<void> => {
  const first = (await readTodoLines(ctx))?.[0];
  if (first !== undefined) throw operationInProgress(operationOf(first.command));
};

/**
 * A run's index check, once the sequence is known: git writes the sequencer
 * before the first replay, so an index that refuses it leaves the whole todo
 * behind for a multi-commit sequence. A committing run refuses unmerged entries
 * and staged changes; under no-commit staged changes ride along, only unmerged entries refuse.
 */
export const assertIndexAcceptsRun = async (
  ctx: Context,
  command: ReplayCommand,
  run: {
    readonly ourId: ObjectId;
    readonly todo: ReadonlyArray<ObjectId>;
    readonly seq: SequenceState;
  },
  opts: SequencerOpts,
): Promise<void> => {
  const { ourId, todo, seq } = run;
  await assertIndexFor(ctx, ourId, opts).catch((failure: unknown) =>
    stopThenRethrow(ctx, command, failure, { seq, remaining: todo, currentHead: ourId }, opts),
  );
};

const assertIndexFor = async (ctx: Context, ourId: ObjectId, opts: SequencerOpts): Promise<void> =>
  opts.noCommit ? assertNoUnmergedEntries(ctx) : assertCleanIndex(ctx, await treeOf(ctx, ourId));

/** The commit to replay, or a merge commit, which a replay refuses. */
type ReplayCommit =
  { readonly kind: 'merge' } | { readonly kind: 'replay'; readonly cData: CommitData };

const MERGE_COMMIT: ReplayCommit = { kind: 'merge' };

/** The commit to replay; a merge commit is reported, for the caller to stop at and refuse. */
const readReplayCommit = async (ctx: Context, source: ObjectId): Promise<ReplayCommit> => {
  const cData = await readCommitData(ctx, source);
  return isMergeCommit(cData) ? MERGE_COMMIT : { kind: 'replay', cData };
};

/** The commit a replay merge applies. */
export interface Replayed {
  readonly source: ObjectId;
  readonly cData: CommitData;
  /** The text a conflict label names `source` by. */
  readonly abbrev: string;
  /** The message built before the merge. */
  readonly draft: string;
}

type CleanMerge = Extract<ApplyMergeResult, { readonly kind: 'clean' }>;

type ConflictedMerge = {
  readonly kind: 'conflict';
  readonly conflicts: ReadonlyArray<MergeConflict>;
};

type ReplayMerge = CleanMerge | ConflictedMerge;

/**
 * Merge one replayed commit into the work tree: refuses to overwrite local
 * changes, and commits a conflicted merge's index under `lock`.
 */
const replayMerge = async (
  ctx: Context,
  lock: IndexLock,
  command: ReplayCommand,
  { cData, abbrev }: Replayed,
  trees: Omit<ApplyMergeInput, 'labels'>,
): Promise<ReplayMerge> => {
  const labels = command.labels(abbrev, replaySubject(cData.message));
  const res = await applyMergeToWorktree(ctx, { ...trees, labels });
  if (res.kind === 'would-overwrite')
    throw workingTreeDirty({ localChanges: res.localChanges, untracked: res.untracked });
  if (res.kind !== 'conflict') return res;
  await lock.commit(res.indexEntries, 'replace');
  return { kind: 'conflict', conflicts: res.conflicts };
};

/**
 * Replay `source` onto HEAD's commit `ourId` under the index lock: a conflict
 * comes back as is, a clean merge goes to `onClean` while the lock is held.
 */
export const replayOntoHead = async <Outcome>(
  ctx: Context,
  command: ReplayCommand,
  replayed: Replayed,
  ourId: ObjectId,
  onClean: (clean: CleanMerge, oursTree: ObjectId, lock: IndexLock) => Promise<Outcome>,
): Promise<Outcome | ConflictedMerge> => {
  const sides = await command.mergeSides(ctx, replayed.cData);
  const oursTree = await treeOf(ctx, ourId);
  const lock = await acquireIndexLock(ctx);
  try {
    const currentIndex = await readIndex(ctx);
    const res = await replayMerge(ctx, lock, command, replayed, {
      ...sides,
      oursTree,
      currentIndex,
    });
    if (res.kind === 'conflict') return res;
    return await onClean(res, oursTree, lock);
  } finally {
    await lock.release();
  }
};

/** Replay `source` onto the accumulated index, its own HEAD being that index's tree. */
const replayOntoIndex = async (
  ctx: Context,
  lock: IndexLock,
  command: ReplayCommand,
  replayed: Replayed,
  currentIndex: GitIndex,
): Promise<ReplayMerge> => {
  const sides = await command.mergeSides(ctx, replayed.cData);
  const oursTree = await synthesizeTreeFromIndex(ctx, currentIndex.entries);
  return replayMerge(ctx, lock, command, replayed, { ...sides, oursTree, currentIndex });
};

/** What a no-commit replay reads its commit with. */
interface ReplaySource {
  readonly oid: ObjectId;
  readonly known: KnownAbbreviations;
  readonly opts: SequencerOpts;
}

const readReplayed = async (
  ctx: Context,
  command: ReplayCommand,
  { oid, known, opts }: ReplaySource,
): Promise<Replayed> => {
  const read = await readReplayCommit(ctx, oid);
  if (read.kind === 'merge') throw command.refuseMerge(oid);
  const { cData } = read;
  const draft = await command.draft(ctx, oid, cData, opts);
  return { source: oid, cData, abbrev: await abbreviationOf(ctx, known, oid), draft };
};

/**
 * One no-commit pass over `todo`: the replays accumulate in the index and work tree without a
 * commit. Like git, the last replay leaves its message (and a revert its stop marker); a conflict
 * leaves the stopped replay's, and keeps the sequencer from there on to resume from.
 */
const applyNoCommit = async (
  ctx: Context,
  command: ReplayCommand,
  todo: ReadonlyArray<ObjectId>,
  resume: NoCommitResume,
): Promise<NoCommitResult> => {
  const lock = await acquireIndexLock(ctx);
  try {
    const replayed = await accumulateReplays(ctx, lock, command, todo, resume);
    if (replayed.kind === 'conflict')
      return await stopNoCommit(ctx, command, todo, resume, replayed);
    if (replayed.kind === 'refused')
      return await refuseNoCommit(ctx, lock, command, { todo, resume, refused: replayed });
    await lock.commit(replayed.index.entries, 'replace');
    if (replayed.last !== undefined)
      await command.writeNoCommitMarkers(ctx, replayed.last, undefined, resume.opts);
    await advanceAbortSafety(ctx, resume.seq, resume.currentHead);
    return { kind: 'no-commit', sources: todo };
  } finally {
    await lock.release();
  }
};

const stopNoCommit = async (
  ctx: Context,
  command: ReplayCommand,
  todo: ReadonlyArray<ObjectId>,
  resume: NoCommitResume,
  stopped: Extract<AccumulatedReplays, { readonly kind: 'conflict' }>,
): Promise<NoCommitResult> => {
  await command.writeNoCommitMarkers(ctx, stopped.replayed, stopped.conflicts, resume.opts);
  await stopSequence(ctx, command, { ...resume, remaining: todo.slice(stopped.at) }, resume.opts);
  await advanceAbortSafety(ctx, resume.seq, resume.currentHead);
  return noCommitConflict(stopped, todo.length);
};

/** What a refused no-commit pass leaves: the replays before it in the index, and the stop. */
interface NoCommitRefusal {
  readonly todo: ReadonlyArray<ObjectId>;
  readonly resume: NoCommitResume;
  readonly refused: Extract<AccumulatedReplays, { readonly kind: 'refused' }>;
}

const keepRefusedNoCommit = async (
  ctx: Context,
  lock: IndexLock,
  command: ReplayCommand,
  { todo, resume, refused }: NoCommitRefusal,
): Promise<void> => {
  const { at, last, index, isMoving } = refused;
  if (last !== undefined) {
    await lock.commit(index.entries, 'replace');
    await command.writeNoCommitMarkers(ctx, last, undefined, resume.opts);
  }
  const { seq, currentHead } = resume;
  const safeHead = isMoving ? currentHead : headBeforeRefusal(seq, at, currentHead);
  const stop = { seq, remaining: todo.slice(at), currentHead: safeHead };
  await stopSequence(ctx, command, stop, resume.opts);
  if (isMoving) await advanceAbortSafety(ctx, seq, currentHead);
};

/** A write that fails too does not hide the refusal: the refusal is thrown, the write's its `cause`. */
const refuseNoCommit = async (
  ctx: Context,
  lock: IndexLock,
  command: ReplayCommand,
  refusal: NoCommitRefusal,
): Promise<never> => {
  const { failure } = refusal.refused;
  await keepRefusedNoCommit(ctx, lock, command, refusal).catch((writeFailure: unknown) => {
    throw withCause(failure, writeFailure);
  });
  throw failure;
};

/** `-n` / `--no-commit`: a fresh run's pass, leaving the state a no-commit run leaves. */
export const runNoCommitReplay = (
  ctx: Context,
  command: ReplayCommand,
  todo: ReadonlyArray<ObjectId>,
  resume: NoCommitResume,
): Promise<NoCommitResult> => applyNoCommit(ctx, command, todo, resume);

/** The sequence a resumed `--no-commit` run belongs to, for the stop it may leave behind. */
export interface NoCommitResume {
  readonly seq: SequenceState;
  readonly opts: SequencerOpts;
  readonly currentHead: ObjectId;
}

/**
 * `--continue` / `--skip` of a `--no-commit` sequence: the same pass over what remains; once it
 * runs to the end the sequencer is done.
 */
export const resumeNoCommitReplay = async (
  ctx: Context,
  command: ReplayCommand,
  rest: ReadonlyArray<ObjectId>,
  resume: NoCommitResume,
): Promise<NoCommitResult> => {
  const result = await applyNoCommit(ctx, command, rest, resume);
  if (result.kind === 'no-commit') await clearSequencer(ctx);
  return result;
};

type AccumulatedReplays =
  | {
      readonly kind: 'conflict';
      readonly at: number;
      readonly replayed: Replayed;
      readonly conflicts: ReadonlyArray<MergeConflict>;
    }
  | {
      readonly kind: 'refused';
      readonly at: number;
      readonly failure: unknown;
      /** Whether git moves abort-safety to HEAD for this failure: never for a refused merge commit. */
      readonly isMoving: boolean;
      readonly index: GitIndex;
      readonly last: Replayed | undefined;
    }
  | { readonly kind: 'accumulated'; readonly index: GitIndex; readonly last: Replayed | undefined };

type ReplayStep =
  | { readonly kind: 'merged'; readonly replayed: Replayed; readonly merge: ReplayMerge }
  | { readonly kind: 'refused'; readonly failure: unknown; readonly isMoving: boolean };

/**
 * The failures git's `do_pick_commit` returns from, moving abort-safety to HEAD on its way out.
 * Any other one ends the process before that: the file keeps the HEAD of the stop, so that an
 * abort still sees the commits made since.
 */
const RETURNED_FAILURES: ReadonlySet<TsgitErrorData['code']> = new Set([
  'WORKING_TREE_DIRTY',
  'RESOURCE_LOCKED',
  'REF_LOCKED',
] as const);

/** Whether `id` is the root tree of the replayed commit or of its parent. */
const isRootTree = async (
  ctx: Context,
  id: ObjectId,
  { tree, parents }: CommitData,
): Promise<boolean> => {
  const parent = parents[0];
  if (id === tree) return true;
  return parent !== undefined && id !== parent && id === (await treeOf(ctx, parent));
};

/** Of the objects a replay can lack, git returns for a root tree and dies on what the merge reads. */
const movesAbortSafety = async (
  ctx: Context,
  failure: unknown,
  cData: CommitData,
): Promise<boolean> => {
  if (!(failure instanceof TsgitError)) return false;
  const { data } = failure;
  if (data.code === 'OBJECT_NOT_FOUND') return isRootTree(ctx, data.id, cData);
  return RETURNED_FAILURES.has(data.code);
};

/** One replay of a no-commit pass; a failure comes back as data, for the pass to keep what precedes it. */
const replayStep = (
  ctx: Context,
  lock: IndexLock,
  command: ReplayCommand,
  source: ReplaySource,
  currentIndex: GitIndex,
): Promise<ReplayStep> =>
  readReplayed(ctx, command, source).then(
    (replayed) =>
      replayOntoIndex(ctx, lock, command, replayed, currentIndex).then(
        (merge): ReplayStep => ({ kind: 'merged', replayed, merge }),
        async (failure: unknown): Promise<ReplayStep> => ({
          kind: 'refused',
          failure,
          isMoving: await movesAbortSafety(ctx, failure, replayed.cData),
        }),
      ),
    (failure: unknown): ReplayStep => ({ kind: 'refused', failure, isMoving: false }),
  );

const noCommitConflict = (
  stopped: Extract<AccumulatedReplays, { readonly kind: 'conflict' }>,
  total: number,
): Extract<NoCommitResult, { readonly kind: 'conflict' }> => ({
  kind: 'conflict',
  commit: stopped.replayed.source,
  conflicts: toConflictList(stopped.conflicts),
  remaining: total - (stopped.at + 1),
});

/**
 * The index lock commits once, so accumulate in memory across replays (the
 * working tree is written per replay by `applyMergeToWorktree`); the caller
 * commits the final accumulated index. Stops at the first conflict or failure.
 */
const accumulateReplays = async (
  ctx: Context,
  lock: IndexLock,
  command: ReplayCommand,
  todo: ReadonlyArray<ObjectId>,
  { seq, opts }: NoCommitResume,
): Promise<AccumulatedReplays> => {
  let currentIndex = await readIndex(ctx);
  let last: Replayed | undefined;
  for (let at = 0; at < todo.length; at += 1) {
    const source = { oid: todo[at] as ObjectId, known: seq.known, opts };
    const step = await replayStep(ctx, lock, command, source, currentIndex);
    if (step.kind === 'refused') return { ...step, at, index: currentIndex, last };
    const { replayed, merge } = step;
    if (merge.kind === 'conflict')
      return { kind: 'conflict', at, replayed, conflicts: merge.conflicts };
    currentIndex = { ...currentIndex, entries: merge.result.newIndexEntries };
    last = replayed;
  }
  return { kind: 'accumulated', index: currentIndex, last };
};

/** Read each commit's subject to build `<verb> <oid> <subject>` todo entries. */
const buildTodoEntries = async (
  ctx: Context,
  command: TodoCommand,
  oids: ReadonlyArray<ObjectId>,
): Promise<ReadonlyArray<ResolvedTodoEntry>> => {
  const entries: ResolvedTodoEntry[] = [];
  for (const oid of oids) {
    const cData = await readCommitData(ctx, oid);
    entries.push({ command, oid, subject: replaySubject(cData.message) });
  }
  return entries;
};

/** A pick or revert run's sequence: whether it replays several commits, and the HEAD it started from. */
export interface SequenceState {
  readonly multiPick: boolean;
  /** The HEAD a fresh run started at; a resume has none and leaves `sequencer/head` as it is. */
  readonly sequenceHead: ObjectId | undefined;
  /** Read before the first replay, as git lists the whole sequence before its first pick. */
  readonly known: KnownAbbreviations;
  /** The todo a resume read, whose lines git writes back as they are; a fresh run has none. */
  readonly todoOnDisk: ReadonlyArray<ResolvedTodoEntry> | undefined;
}

/** The sequence of a run over `todo`, abbreviated against the store as it stands now. */
export const openSequence = async (
  ctx: Context,
  todo: ReadonlyArray<ObjectId>,
  sequence: Omit<SequenceState, 'known' | 'todoOnDisk'>,
): Promise<SequenceState> => ({
  ...sequence,
  known: await abbreviateAll(ctx, todo),
  todoOnDisk: undefined,
});

/** The sequence a resume goes on with. */
export const resumeSequence = ({ known, todoOnDisk }: ResumeState): SequenceState => ({
  multiPick: true,
  sequenceHead: undefined,
  known,
  todoOnDisk,
});

/** Where a sequence stopped: the stopped commit, first in `remaining`, and the HEAD it stopped over. */
export interface StopContext {
  readonly seq: SequenceState;
  readonly source: ObjectId;
  readonly cData: CommitData;
  readonly draft: string;
  readonly remaining: ReadonlyArray<ObjectId>;
  readonly currentHead: ObjectId;
}

/** Where a sequence stops, a refusal before its first replay included: then `currentHead` is unset. */
type SequenceStop = Pick<StopContext, 'seq' | 'remaining'> & {
  readonly currentHead: ObjectId | undefined;
};

/**
 * The HEAD git's abort-safety names once it refuses the replay at `at` before starting it: the
 * last one the run stood on. A resume that replayed nothing has none, and leaves the file as it
 * is: the user may have moved HEAD since the stop, and a skip or an abort must still see it.
 */
const headBeforeRefusal = (
  seq: SequenceState,
  at: number,
  currentHead: ObjectId,
): ObjectId | undefined => (at > 0 || seq.sequenceHead !== undefined ? currentHead : undefined);

/** The todo lines of the stopped commit and the ones after it. */
const remainingEntries = async (
  ctx: Context,
  command: ReplayCommand,
  { seq, remaining }: Pick<StopContext, 'seq' | 'remaining'>,
): Promise<ReadonlyArray<ResolvedTodoEntry>> =>
  seq.todoOnDisk?.slice(-remaining.length) ??
  (await buildTodoEntries(ctx, command.todoCommand, remaining));

/** Persist the sequencer dir when a multi-commit sequence stops; a single commit leaves none. */
export const stopSequence = async (
  ctx: Context,
  command: ReplayCommand,
  stop: SequenceStop,
  opts: SequencerOpts,
): Promise<void> => {
  if (!stop.seq.multiPick) return;
  // `head` and `opts` are written once, when the sequence starts: a resume leaves their bytes.
  const starting = stop.seq.sequenceHead;
  if (starting !== undefined) await writeSequencerHead(ctx, starting);
  await writeSequencerTodo(ctx, await remainingEntries(ctx, command, stop), stop.seq.known);
  if (stop.currentHead !== undefined) await writeAbortSafety(ctx, stop.currentHead);
  if (starting !== undefined) await writeSequencerOpts(ctx, opts);
};

/**
 * A sequence stops AT a merge commit it has no mainline for, keeping it first in the todo and
 * what was replayed before it. No marker is written, since its replay never started.
 */
const refuseMergeAt = async (
  ctx: Context,
  command: ReplayCommand,
  {
    seq,
    todo,
    at,
    currentHead,
  }: {
    readonly seq: SequenceState;
    readonly todo: ReadonlyArray<ObjectId>;
    readonly at: number;
    readonly currentHead: ObjectId;
  },
  opts: SequencerOpts,
): Promise<never> => {
  const safeHead = headBeforeRefusal(seq, at, currentHead);
  await stopSequence(ctx, command, { seq, remaining: todo.slice(at), currentHead: safeHead }, opts);
  throw command.refuseMerge(todo[at] as ObjectId);
};

/**
 * A replay that fails to run stops the sequence on that commit, as git's
 * `fatal: ... failed` leaves it: the sequencer rescheduled, no stop marker.
 * git writes the sequencer before it picks, so whatever the failure was. A write
 * that fails too does not hide it: the replay's failure is thrown, the write's its `cause`.
 */
export const stopThenRethrow = async (
  ctx: Context,
  command: ReplayCommand,
  failure: unknown,
  stop: SequenceStop,
  opts: SequencerOpts,
): Promise<never> => {
  await stopSequence(ctx, command, stop, opts).catch((writeFailure: unknown) => {
    throw withCause(failure, writeFailure);
  });
  throw failure;
};

/**
 * A lone run that fails once it started still moves a leftover sequencer's abort-safety to HEAD, as
 * git's `do_pick_commit` does on its way out. A write that fails too does not hide the failure:
 * the failure is thrown, the write's its `cause`.
 */
const touchBesideFailure = (
  ctx: Context,
  failure: unknown,
  seq: SequenceState,
  head: ObjectId,
): Promise<void> =>
  advanceAbortSafety(ctx, seq, head).catch((writeFailure: unknown) => {
    throw withCause(failure, writeFailure);
  });

/**
 * A pick that fails once it started stops the sequence as `stopThenRethrow`, abort-safety moving to
 * HEAD only for the failures git moves it for.
 */
export const refusePickThenRethrow = async (
  ctx: Context,
  command: ReplayCommand,
  failure: unknown,
  stop: Pick<StopContext, 'seq' | 'cData' | 'remaining' | 'currentHead'> & { readonly at: number },
  opts: SequencerOpts,
): Promise<never> => {
  const { seq, cData, remaining, at, currentHead } = stop;
  if (!(await movesAbortSafety(ctx, failure, cData))) {
    const safeHead = headBeforeRefusal(seq, at, currentHead);
    return stopThenRethrow(ctx, command, failure, { seq, remaining, currentHead: safeHead }, opts);
  }
  await touchBesideFailure(ctx, failure, seq, currentHead);
  return stopThenRethrow(ctx, command, failure, stop, opts);
};

/** How a replayed commit stops a sequence: on a conflict, or changing nothing. */
export type StopOutcome =
  | { readonly kind: 'conflict'; readonly conflicts: ReadonlyArray<MergeConflict> }
  | { readonly kind: 'empty' };

/**
 * The tail a pick or revert stop shares once its own markers are written: the
 * sequencer dir, then, for an empty stop, the status pass of the `git commit`
 * child git hands it to, which dies over the stop state.
 */
export const finishReplayStop = async (
  ctx: Context,
  command: ReplayCommand,
  outcome: StopOutcome,
  stop: StopContext,
  opts: SequencerOpts,
): Promise<void> => {
  await stopSequence(ctx, command, stop, opts);
  await advanceAbortSafety(ctx, stop.seq, stop.currentHead);
  if (outcome.kind === 'empty') await assertDiffConfigValid(ctx, 'status');
};

/** The commits a stopped sequence still holds after the stopped one. */
export const commitsAfterStop = (stop: StopContext): number => stop.remaining.length - 1;

/** How applying one commit ends: committed, or stopping the sequence. */
export type StepOutcome = StopOutcome | { readonly kind: 'committed'; readonly id: ObjectId };

/** The commits a committing run replays, and how its command applies one. */
export interface ReplayRun {
  readonly todo: ReadonlyArray<ObjectId>;
  readonly startOurId: ObjectId;
  readonly seq: SequenceState;
  readonly opts: SequencerOpts;
  readonly applyOne: (replayed: Replayed, ourId: ObjectId) => Promise<StepOutcome>;
}

/** A stop the run leaves for its command to persist. */
interface StoppedRun {
  readonly kind: 'stopped';
  readonly outcome: StopOutcome;
  readonly stop: StopContext;
}

export type ReplayRunResult =
  { readonly kind: 'completed'; readonly applied: ReadonlyArray<ReplayedCommit> } | StoppedRun;

type CommittingStep = { readonly kind: 'committed'; readonly commit: ReplayedCommit } | StoppedRun;

/** Apply the commit `stop` names over its HEAD; one that fails to run stops the sequence there. */
const applyStep = async (
  ctx: Context,
  command: ReplayCommand,
  { todo, opts, applyOne }: ReplayRun,
  stop: Omit<StopContext, 'draft'>,
): Promise<{ readonly outcome: StepOutcome; readonly draft: string }> => {
  const { seq, source, cData, currentHead } = stop;
  const abbrev = await abbreviationOf(ctx, seq.known, source);
  const at = todo.length - stop.remaining.length;
  return command
    .draft(ctx, source, cData, opts)
    .then(async (draft) => ({
      draft,
      outcome: await applyOne({ source, cData, abbrev, draft }, currentHead),
    }))
    .catch((failure: unknown) =>
      refusePickThenRethrow(ctx, command, failure, { ...stop, at }, opts),
    );
};

const commitStep = async (
  ctx: Context,
  command: ReplayCommand,
  run: ReplayRun,
  { at, currentHead }: { readonly at: number; readonly currentHead: ObjectId },
): Promise<CommittingStep> => {
  const { todo, seq, opts } = run;
  const source = todo[at] as ObjectId;
  const read = await readReplayCommit(ctx, source);
  if (read.kind === 'merge')
    return refuseMergeAt(ctx, command, { seq, todo, at, currentHead }, opts);
  const stop = { seq, source, cData: read.cData, remaining: todo.slice(at), currentHead };
  const { outcome, draft } = await applyStep(ctx, command, run, stop);
  if (outcome.kind !== 'committed') return { kind: 'stopped', outcome, stop: { ...stop, draft } };
  await clearPickStopState(ctx);
  await advanceAbortSafety(ctx, seq, outcome.id);
  return { kind: 'committed', commit: { source, created: outcome.id } };
};

/**
 * Drive the work-list from `startOurId`, committing each clean replay. It returns at the
 * first stop, unpersisted; on full consumption it clears a multi-commit sequencer.
 */
export const replaySequence = async (
  ctx: Context,
  command: ReplayCommand,
  run: ReplayRun,
): Promise<ReplayRunResult> => {
  const applied: ReplayedCommit[] = [];
  let currentHead = run.startOurId;
  for (let at = 0; at < run.todo.length; at += 1) {
    const step = await commitStep(ctx, command, run, { at, currentHead });
    if (step.kind === 'stopped') return step;
    applied.push(step.commit);
    currentHead = step.commit.created;
  }
  if (run.seq.multiPick) await clearSequencer(ctx);
  return { kind: 'completed', applied };
};

/** The state a `--continue` / `--skip` resumes: the stopped commit and the todo on disk. */
export interface ResumeState {
  readonly source: ObjectId | undefined;
  readonly todoOnDisk: ReadonlyArray<ResolvedTodoEntry> | undefined;
  /** One abbreviation per todo entry, read before the resume writes anything. */
  readonly known: KnownAbbreviations;
}

/** The oids of the todo on disk, the stopped entry first. */
export const todoOidsOf = ({
  todoOnDisk,
}: Pick<ResumeState, 'todoOnDisk'>): ReadonlyArray<ObjectId> =>
  (todoOnDisk ?? []).map((entry) => entry.oid);

/**
 * A resume's pre-flight (after the caller's operational-tier check): a work
 * tree, a stopped replay or a non-empty todo to resume, and every source loadable.
 */
export const openReplayResume = async (
  ctx: Context,
  command: ReplayCommand,
  label: string,
): Promise<ResumeState> => {
  requireWorkTree(ctx, label);
  const source = await command.readStopHead(ctx);
  const todoOnDisk = await readOwnTodo(ctx, command);
  if (source === undefined && (todoOnDisk ?? []).length === 0) {
    throw noOperationInProgress(command.operation);
  }
  await assertEverySourceLoadable(ctx);
  return resumeStateOf(ctx, source, todoOnDisk);
};

/** The todo on disk; git refuses to go on with one that holds the other command's lines. */
const readOwnTodo = async (
  ctx: Context,
  command: ReplayCommand,
): Promise<ReadonlyArray<ResolvedTodoEntry> | undefined> => {
  const foreign = (await readTodoLines(ctx))?.find((line) => line.command !== command.todoCommand);
  if (foreign !== undefined) throw operationInProgress(operationOf(foreign.command));
  return readSequencerTodo(ctx);
};

/**
 * The stop marker's commit. Without a marker there is a replay to skip only when
 * the todo is this command's and HEAD has not moved since it stopped: the user
 * who committed the resolution has nothing left to drop.
 */
const requireSkippableReplay = async (
  ctx: Context,
  command: ReplayCommand,
  ourId: ObjectId,
): Promise<ObjectId | undefined> => {
  const source = await command.readStopHead(ctx);
  if (source !== undefined) return source;
  const next = (await readTodoLines(ctx))?.[0];
  if (next?.command !== command.todoCommand) throw noOperationInProgress(command.operation);
  if ((await readAbortSafety(ctx)) !== ourId) throw nothingToSkip(command.operation);
  return undefined;
};

const resumeStateOf = async (
  ctx: Context,
  source: ObjectId | undefined,
  todoOnDisk: ReadonlyArray<ResolvedTodoEntry> | undefined,
): Promise<ResumeState> => ({
  source,
  todoOnDisk,
  known: await abbreviateAll(ctx, todoOidsOf({ todoOnDisk })),
});

/** What a `--skip` goes on with once the stopped replay is dropped, and the HEAD it goes on from. */
export interface SkippedReplay {
  readonly resume: ResumeState;
  readonly ourId: ObjectId;
}

/**
 * Drop the stopped replay, then read the todo: git resets before it looks the
 * ids up, and the reset itself ends a sequence stopped on its last step.
 */
export const skipStoppedReplay = async (
  ctx: Context,
  command: ReplayCommand,
  label: string,
): Promise<SkippedReplay> => {
  const ourId = await resolveRef(ctx, await requireSymbolicHead(ctx, label));
  const source = await requireSkippableReplay(ctx, command, ourId);
  await assertEverySourceLoadable(ctx);
  await skipSequencerReset(ctx, ourId);
  return { ourId, resume: await resumeStateOf(ctx, source, await readOwnTodo(ctx, command)) };
};

/** The branch an attached HEAD names; a `--continue` refuses a detached one. */
export const requireContinuableHead = async (ctx: Context, label: string): Promise<RefName> => {
  const head = await readHeadRaw(ctx);
  if (head.kind !== 'symbolic')
    throw unsupportedOperation(label, 'cannot continue with detached HEAD');
  return head.target;
};

/** How finalising a stopped replay from the resolved index ended. */
export type Finalised = { readonly created: ObjectId } | { readonly empty: true };

/** The commit a resolved replay records: who authored it and how HEAD's reflog reads. */
export interface ResolvedCommit {
  readonly authorFor: (committer: AuthorIdentity) => AuthorIdentity;
  readonly reflogMessage: (subject: string) => string;
}

/**
 * Commit the resolved index tree onto `ourId`: single parent, the current
 * identity as committer, the `MERGE_MSG` draft (comments stripped) as message.
 */
export const commitResolvedReplay = async (
  ctx: Context,
  { ourId, tree }: { ourId: ObjectId; tree: ObjectId },
  resolved: ResolvedCommit,
): Promise<ObjectId> => {
  const committer = await resolveCurrentIdentity(ctx);
  const message = sanitizeMessage(stripComments((await readMergeMsg(ctx)) ?? ''), {
    allowEmpty: false,
  });
  const author = resolved.authorFor(committer);
  const parents = [ourId];
  const id = await createCommit(ctx, {
    tree,
    parents,
    author,
    committer,
    message,
    extraHeaders: [],
  });
  // Written through the literal `HEAD` — a `--continue` refuses on a detached
  // HEAD, so `HEAD` always names the branch being advanced here.
  const reflogMessage = resolved.reflogMessage(subjectLine(message));
  await updateRef(ctx, HEAD, id, { expected: ourId, reflogMessage });
  return id;
};

/**
 * Finalise the stopped replay from the resolved index onto `ourId`. Refuses an
 * unmerged index; a resolution that changes nothing re-stops empty (unless
 * `allowEmpty`), keeping the stop marker. A committed one clears the stop.
 */
export const finaliseResolvedReplay = async (
  ctx: Context,
  command: ReplayCommand,
  ourId: ObjectId,
  { allowEmpty, commit }: { allowEmpty: boolean; commit: (tree: ObjectId) => Promise<ObjectId> },
): Promise<Finalised> => {
  const indexTree = await writeIndexCacheTree(ctx);
  if (indexTree === (await treeOf(ctx, ourId)) && !allowEmpty) return { empty: true };
  const created = await commit(indexTree);
  await command.clearStopHead(ctx);
  await clearMergeMsg(ctx);
  await removeAutoMerge(ctx);
  return { created };
};

/** Where a `--continue` resumes the todo from, or the empty stop it re-surfaces. */
export type ContinueStart =
  | Extract<ReplayStop, { readonly kind: 'empty' }>
  | {
      readonly kind: 'resume';
      readonly applied: ReadonlyArray<ReplayedCommit>;
      readonly ourId: ObjectId;
      /** The todo left to replay: the stopped entry (`todo[0]`) is dropped, finalised or markerless. */
      readonly rest: ReadonlyArray<ObjectId>;
    };

/**
 * Finalise the stopped replay (when one is in progress) onto `ourId`. A
 * resolution that changes nothing re-stops empty; a committed one is the first
 * applied commit and the HEAD the remaining todo resumes from. A stop that left
 * no marker (a refused merge commit, a failed strategy) is dropped as git does,
 * provided the index still matches HEAD.
 */
export const finaliseStoppedReplay = async (
  ctx: Context,
  { source, todoOnDisk }: ResumeState,
  ourId: ObjectId,
  finalise: (source: ObjectId, ourId: ObjectId) => Promise<Finalised>,
): Promise<ContinueStart> => {
  const todo = (todoOnDisk ?? []).map((entry) => entry.oid);
  if (source === undefined) {
    await assertCleanIndex(ctx, await treeOf(ctx, ourId));
    return { kind: 'resume', applied: [], ourId, rest: todo.slice(1) };
  }
  const remaining = todoOnDisk !== undefined ? todoOnDisk.length - 1 : 0;
  const done = await finalise(source, ourId);
  if ('empty' in done) return { kind: 'empty', commit: source, remaining };
  const applied = [{ source, created: done.created }];
  return { kind: 'resume', applied, ourId: done.created, rest: todo.slice(1) };
};

export interface ReplayAbortResult {
  readonly head: ObjectId;
  readonly branch: RefName;
  /** False when HEAD had moved since the stop: only the sequence is dropped, as git warns. */
  readonly rewound: boolean;
}

/**
 * Abort the replay: hard-reset the working tree, index, and branch to the
 * pre-sequence HEAD (sequencer `head`, or the current HEAD for a lone replay),
 * and clear all state. The branch update records git's faithful
 * `reset: moving to <oid>` reflog. Refuses when nothing is in progress. A sequence whose HEAD
 * moved since it stopped is not rewound: that would drop the commits the user made on top.
 */
export const abortReplay = async (
  ctx: Context,
  command: ReplayCommand,
  label: string,
): Promise<ReplayAbortResult> => {
  requireWorkTree(ctx, label);
  const source = await command.readStopHead(ctx);
  const seqHead = await readSequencerHead(ctx);
  if (source === undefined && seqHead === undefined) throw noOperationInProgress(command.operation);
  const branch = await requireSymbolicHead(ctx, label);
  const ourId = await resolveRef(ctx, branch);
  if (seqHead !== undefined && (await readAbortSafety(ctx)) !== ourId) {
    await clearSequencer(ctx);
    return { head: ourId, branch, rewound: false };
  }
  const target = seqHead ?? ourId;
  await abortSequencerReset(ctx, { target });
  return { head: target, branch, rewound: true };
};
