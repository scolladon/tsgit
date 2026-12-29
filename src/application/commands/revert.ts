/**
 * `revert` — record new commits that undo the changes introduced by existing
 * commits. The inverse of `cherry-pick`: each revert is a new single-parent
 * commit authored by the **current identity** (not the reverted commit's author)
 * whose patch is the **reverse** 3-way merge (`base = C`, `ours = HEAD`,
 * `theirs = parent(C)`) applied through the shared `applyMergeToWorktree`
 * primitive. Conflicts stop with a dedicated `REVERT_HEAD` state; an empty
 * revert (no net change) stops markerless (git has no `--allow-empty`).
 */
import { revertMergeNoMainline } from '../../domain/commands/error.js';
import { sortedRecordedPaths } from '../../domain/diff/index.js';
import { type ConflictType, type MergeConflict, revertLabels } from '../../domain/merge/index.js';
import { subjectLine } from '../../domain/objects/commit-message.js';
import type { FilePath, ObjectId, RefName } from '../../domain/objects/index.js';
import { commitReflog, revertReflog } from '../../domain/reflog/reflog-messages.js';
import type { SequencerCleanup } from '../../domain/sequencer/index.js';
import {
  REVERT,
  REVERT_ABORT,
  REVERT_CONTINUE,
  REVERT_SKIP,
} from '../../domain/sequencer/operation-labels.js';
import type { Context } from '../../ports/context.js';
import { createCommit } from '../primitives/create-commit.js';
import {
  assertDiffConfigValid,
  assertOperationalRepositoryWithDiffConfig,
} from '../primitives/internal/diff-config-gate.js';
import { resolveRef } from '../primitives/resolve-ref.js';
import { updateRef } from '../primitives/update-ref.js';
import { writeTree } from '../primitives/write-tree.js';
import { conflictMergeMsg } from './internal/cherry-pick-state.js';
import { configuredCleanup, sequenceCleanup } from './internal/commit-hooks.js';
import { sanitizeMessage } from './internal/commit-message.js';
import { resolveCurrentIdentity } from './internal/current-identity.js';
import { treeOf } from './internal/history-rewrite.js';
import { writeMergeMsg } from './internal/merge-state.js';
import {
  abortReplay,
  assertIndexAcceptsRun,
  commitResolvedReplay,
  commitsAfterStop,
  type Finalised,
  finaliseResolvedReplay,
  finaliseStoppedReplay,
  finishReplayStop,
  HEAD,
  openReplayResume,
  openReplayRun,
  openSequence,
  type ReplayCommand,
  type Replayed,
  type ResumeState,
  replayOntoHead,
  replaySequence,
  requireContinuableHead,
  resumeNoCommitReplay,
  resumeSequence,
  runNoCommitReplay,
  type SequenceState,
  type StepOutcome,
  type StopContext,
  type StopOutcome,
  skipStoppedReplay,
  toConflictList,
  todoOidsOf,
} from './internal/replay-sequence.js';
import {
  clearRevertHead,
  readRevertHead,
  revertMessage,
  writeRevertHead,
} from './internal/revert-state.js';
import { isSequence } from './internal/sequencer-revisions.js';
import { readSequencerOpts, type SequencerOpts } from './internal/sequencer-state.js';

export type { ConflictType } from '../../domain/merge/index.js';

export interface RevertRunInput {
  /** Revisions to revert, in argument order — a commit-ish each. */
  readonly commits: ReadonlyArray<string>;
  /** -n / --no-commit: apply each reverse change to the index + working tree
   *  only; never commit. Several reverts that stop keep their sequencer. */
  readonly noCommit?: boolean;
}

export interface RevertedCommit {
  readonly source: ObjectId;
  readonly created: ObjectId;
}

export interface RevertConflict {
  readonly path: FilePath;
  readonly type: ConflictType;
}

export type RevertResult =
  | { readonly kind: 'reverted'; readonly commits: ReadonlyArray<RevertedCommit> }
  | { readonly kind: 'no-commit'; readonly sources: ReadonlyArray<ObjectId> }
  | {
      readonly kind: 'conflict';
      readonly commit: ObjectId;
      readonly conflicts: ReadonlyArray<RevertConflict>;
      readonly remaining: number;
    }
  | { readonly kind: 'empty'; readonly commit: ObjectId; readonly remaining: number };

/** The empty tree (`theirs` of a root-commit revert): materialised so it can be read. */
const emptyTree = (ctx: Context): Promise<ObjectId> => writeTree(ctx, []);

/** A revert replays `C` as the reverse 3-way merge `base = C`, `theirs = parent(C)`. */
const REVERT_COMMAND: ReplayCommand = {
  operation: REVERT,
  todoCommand: 'revert',
  detachedRefusal: 'cannot revert with detached HEAD',
  readStopHead: readRevertHead,
  clearStopHead: clearRevertHead,
  refuseMerge: revertMergeNoMainline,
  mergeSides: async (ctx, cData) => {
    const parentId = cData.parents[0];
    const theirsTree = parentId !== undefined ? await treeOf(ctx, parentId) : await emptyTree(ctx);
    return { baseTree: cData.tree, theirsTree };
  },
  labels: revertLabels,
  draft: (_ctx, source, cData) => Promise.resolve(revertMessage(cData, source)),
  writeNoCommitMarkers: async (ctx, { source, draft }, conflicts, opts) => {
    await writeRevertHead(ctx, source);
    const cleanup = await sequenceCleanup(ctx, opts);
    await writeMergeMsg(ctx, withConflictBlock(draft, conflicts, cleanup));
  },
};

/** The draft, with git's `# Conflicts:` block when the revert stopped on some. */
const withConflictBlock = (
  draft: string,
  conflicts: ReadonlyArray<MergeConflict> | undefined,
  cleanup: SequencerCleanup | undefined,
): string =>
  conflicts !== undefined
    ? conflictMergeMsg(draft, sortedRecordedPaths(conflicts), cleanup)
    : draft;

/** Build the new single-parent revert commit; returns its id and message subject (reflog). */
const buildRevertCommit = async (
  ctx: Context,
  draft: string,
  parentId: ObjectId,
  tree: ObjectId,
): Promise<{ readonly id: ObjectId; readonly subject: string }> => {
  const identity = await resolveCurrentIdentity(ctx);
  // Stryker disable next-line BooleanLiteral: equivalent — the draft always holds a non-empty `Revert "<subject>"\n\nThis reverts commit <oid>.\n` body, so the empty-message guard never fires; allowEmpty false vs true is indistinguishable.
  const message = sanitizeMessage(draft, { allowEmpty: false });
  const id = await createCommit(ctx, {
    tree,
    parents: [parentId],
    author: identity,
    committer: identity,
    message,
    extraHeaders: [],
  });
  return { id, subject: subjectLine(message) };
};

/** Apply one commit's reverse change onto `ourId`, committing when the merge is clean. */
const applyOneRevert = (ctx: Context, replayed: Replayed, ourId: ObjectId): Promise<StepOutcome> =>
  replayOntoHead(ctx, REVERT_COMMAND, replayed, ourId, async (res, oursTree, lock) => {
    if (res.indexTree === oursTree) return { kind: 'empty' };
    await lock.commit(res.result.newIndexEntries, 'replace');
    const { id, subject } = await buildRevertCommit(ctx, replayed.draft, ourId, res.indexTree);
    // Written through the literal `HEAD` — revert refuses on a detached
    // HEAD, so `HEAD` always names the branch being advanced here.
    await updateRef(ctx, HEAD, id, { expected: ourId, reflogMessage: revertReflog(subject) });
    return { kind: 'committed', id };
  });

/** Persist single-revert conflict state (`REVERT_HEAD` + the `Revert "…"` MERGE_MSG). */
const persistStop = async (
  ctx: Context,
  { source, draft }: StopContext,
  conflicts: ReadonlyArray<MergeConflict>,
  cleanup: SequencerCleanup | undefined,
): Promise<void> => {
  await writeRevertHead(ctx, source);
  await writeMergeMsg(ctx, withConflictBlock(draft, conflicts, cleanup));
};

// revert exposes no record-origin or allow-empty flag: a run adds only no-commit and the cleanup mode.
const REVERT_SEQUENCER_OPTS: SequencerOpts = {
  recordOrigin: false,
  allowEmpty: false,
  noCommit: false,
};

/** Persist a conflict/empty stop (markers + sequencer for a multi-revert) and shape the result. */
const stopRun = async (
  ctx: Context,
  outcome: StopOutcome,
  stop: StopContext,
  opts: SequencerOpts,
): Promise<RevertResult> => {
  if (outcome.kind === 'conflict')
    await persistStop(ctx, stop, outcome.conflicts, await sequenceCleanup(ctx, opts));
  else await writeMergeMsg(ctx, stop.draft);
  await finishReplayStop(ctx, REVERT_COMMAND, outcome, stop, opts);
  const remaining = commitsAfterStop(stop);
  return outcome.kind === 'conflict'
    ? {
        kind: 'conflict',
        commit: stop.source,
        conflicts: toConflictList(outcome.conflicts),
        remaining,
      }
    : { kind: 'empty', commit: stop.source, remaining };
};

/**
 * Replay the reverts from `startOurId`. A conflict persists `REVERT_HEAD` + `MERGE_MSG`; an empty
 * revert or a merge commit stops markerless (git has no `--allow-empty`). For a multi-
 * revert sequence each stop also persists the sequencer dir (current at `todo[0]`).
 */
const runSequence = async (
  ctx: Context,
  todo: ReadonlyArray<ObjectId>,
  startOurId: ObjectId,
  opts: SequencerOpts,
  seq: SequenceState,
): Promise<RevertResult> => {
  const run = await replaySequence(ctx, REVERT_COMMAND, {
    todo,
    startOurId,
    seq,
    opts,
    applyOne: (replayed, ourId) => applyOneRevert(ctx, replayed, ourId),
  });
  return run.kind === 'completed'
    ? { kind: 'reverted', commits: run.applied }
    : stopRun(ctx, run.outcome, run.stop, opts);
};

export const revertRun = async (ctx: Context, input: RevertRunInput): Promise<RevertResult> => {
  await assertOperationalRepositoryWithDiffConfig(ctx, { diff: 'sequencer', workTree: REVERT });
  const { ourId, revisions } = await openReplayRun(ctx, REVERT_COMMAND, input.commits);
  const todo = revisions.commits;
  const opts: SequencerOpts = {
    ...REVERT_SEQUENCER_OPTS,
    noCommit: input.noCommit === true,
    cleanup: await configuredCleanup(ctx),
  };
  const seq = await openSequence(ctx, todo, {
    multiPick: isSequence(input.commits, revisions),
    sequenceHead: ourId,
  });
  await assertIndexAcceptsRun(ctx, REVERT_COMMAND, { ourId, todo, seq }, opts);
  if (opts.noCommit)
    return runNoCommitReplay(ctx, REVERT_COMMAND, todo, { seq, opts, currentHead: ourId });
  return runSequence(ctx, todo, ourId, opts, seq);
};

/**
 * Finalise the in-progress conflicted revert from the resolved index: a
 * single-parent commit by the current identity with the `MERGE_MSG` draft
 * (comments stripped), reflog **`commit: <subject>`** (plain — git writes no
 * `commit (revert):` prefix, verified). A no-change resolution re-stops empty,
 * **keeping** `REVERT_HEAD` (git's "nothing to commit" — the user must `skip`
 * or `commit --allow-empty`).
 */
const finaliseInProgressRevert = (ctx: Context, ourId: ObjectId): Promise<Finalised> =>
  finaliseResolvedReplay(ctx, REVERT_COMMAND, ourId, {
    allowEmpty: false,
    commit: (tree) =>
      commitResolvedReplay(
        ctx,
        { ourId, tree },
        { authorFor: (committer) => committer, reflogMessage: commitReflog },
      ),
  });

/**
 * Finalise the in-progress conflicted revert (if any) as a single-parent commit,
 * then resume the remaining sequencer reverts. Refuses when nothing is in progress
 * or the index is unmerged; a resolution that yields no change re-stops empty.
 */
export const revertContinue = async (ctx: Context): Promise<RevertResult> => {
  await assertOperationalRepositoryWithDiffConfig(ctx, {
    diff: 'sequencer',
    workTree: REVERT_CONTINUE,
  });
  const resume = await openReplayResume(ctx, REVERT_COMMAND, REVERT_CONTINUE);
  // git runs its commit child only for a stop still pending; a resolution committed by hand commits nothing here.
  if (resume.source !== undefined) await assertDiffConfigValid(ctx, 'status');
  const branch = await requireContinuableHead(ctx, REVERT_CONTINUE);
  const opts = await resolveResumeOpts(ctx, resume);
  const start = await finaliseStoppedReplay(
    ctx,
    resume,
    await resolveRef(ctx, branch),
    (_, ourId) => finaliseInProgressRevert(ctx, ourId),
  );
  if (start.kind === 'empty') return start;
  const { applied, ourId, rest } = start;
  // An empty `rest` flows through `runSequence` unchanged (it clears the sequencer
  // and returns `reverted []`), so no separate early-return is needed.
  const result = await resumeReverts(ctx, rest, ourId, opts, resume);
  return result.kind === 'reverted'
    ? { kind: 'reverted', commits: [...applied, ...result.commits] }
    : result;
};

/** A sequence's persisted options; a lone stop has none. */
const resolveResumeOpts = async (
  ctx: Context,
  { todoOnDisk }: ResumeState,
): Promise<SequencerOpts> =>
  todoOnDisk === undefined ? REVERT_SEQUENCER_OPTS : readSequencerOpts(ctx);

/** The reverts a resume has left: committed one by one, or applied unstaged when the sequence is `--no-commit`. */
const resumeReverts = async (
  ctx: Context,
  rest: ReadonlyArray<ObjectId>,
  ourId: ObjectId,
  opts: SequencerOpts,
  resume: ResumeState,
): Promise<RevertResult> => {
  const seq = resumeSequence(resume);
  if (!opts.noCommit || rest.length === 0) return runSequence(ctx, rest, ourId, opts, seq);
  return resumeNoCommitReplay(ctx, REVERT_COMMAND, rest, { seq, opts, currentHead: ourId });
};

export interface RevertAbortResult {
  readonly head: ObjectId;
  readonly branch: RefName;
  /** False when HEAD had moved since the stop: only the sequence is dropped, as git warns. */
  readonly rewound: boolean;
}

/**
 * Drop the in-progress revert: hard-reset to HEAD (discarding its half-applied
 * state), then resume the remaining sequencer reverts (if any).
 */
export const revertSkip = async (ctx: Context): Promise<RevertResult> => {
  await assertOperationalRepositoryWithDiffConfig(ctx, {
    diff: 'sequencer',
    workTree: REVERT_SKIP,
  });
  const { resume, ourId } = await skipStoppedReplay(ctx, REVERT_COMMAND, REVERT_SKIP);
  const opts = await resolveResumeOpts(ctx, resume);
  // An empty `rest` flows through `runSequence` (clears the sequencer, returns
  // `reverted []`); no separate early-return is needed.
  return resumeReverts(ctx, todoOidsOf(resume).slice(1), ourId, opts, resume);
};

/**
 * Abort the revert: hard-reset the working tree, index, and branch to the
 * pre-sequence HEAD (sequencer `head`, or the current HEAD for a lone revert),
 * and clear all state. The branch update records git's faithful
 * `reset: moving to <oid>` reflog. Refuses when nothing is in progress. A sequence
 * whose HEAD moved since it stopped is dropped, not rewound (`rewound: false`).
 */
export const revertAbort = async (ctx: Context): Promise<RevertAbortResult> => {
  await assertOperationalRepositoryWithDiffConfig(ctx, {
    diff: 'sequencer',
    workTree: REVERT_ABORT,
  });
  return abortReplay(ctx, REVERT_COMMAND, REVERT_ABORT);
};
