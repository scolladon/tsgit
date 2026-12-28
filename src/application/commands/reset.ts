/**
 * `reset` porcelain — move HEAD and (per mode) the index and working tree to a
 * target commit, faithful to `git reset --soft|--mixed|--hard`. The resulting
 * HEAD, index, and working tree read back (via `git rev-parse` /
 * `git ls-files --stage`) match canonical git; raw index bytes differ only by
 * per-host stat-cache fields.
 *
 * @writes
 *   surface: reset
 *   kind:    equivalent-under-readback
 *   format:  git-index-tree-state
 */
import {
  operationInProgress,
  revparseUnresolved,
  workingTreeDirty,
} from '../../domain/commands/error.js';
import type { GitIndex } from '../../domain/git-index/index.js';
import { bareRepository } from '../../domain/index.js';
import { unexpectedObjectType } from '../../domain/objects/error.js';
import type { ObjectId, RefName } from '../../domain/objects/index.js';
import { MERGE_HEAD } from '../../domain/refs/state-files.js';
import { MERGE } from '../../domain/sequencer/operation-labels.js';
import type { Context } from '../../ports/context.js';
import { buildIndexFromTree } from '../primitives/build-index-from-tree.js';
import { withFilterProcessPool } from '../primitives/internal/filter-process-pool.js';
import type { IndexLock } from '../primitives/internal/index-lock.js';
import { peelChain, tagHop } from '../primitives/internal/peel-chain.js';
import { applyResetSkipWorktree } from '../primitives/internal/reset-skip-worktree.js';
import { withEntryKinds } from '../primitives/internal/sparse-entry-kinds.js';
import { materializeTreeJudging } from '../primitives/materialize-tree.js';
import { readIndex } from '../primitives/read-index.js';
import { readObject } from '../primitives/read-object.js';
import { loadSparseLookup, loadSparseMatcher } from '../primitives/read-sparse-checkout.js';
import { checkoutMetadataFor } from './internal/checkout-metadata.js';
import { narrowedToFirstPath } from './internal/first-blocking-path.js';
import { acquireIndexLock } from './internal/index-update.js';
import { refreshedIndex } from './internal/refresh-index.js';
import {
  assertOperationalRepository,
  readHeadRaw,
  requireWorkTree,
} from './internal/repo-state.js';
import { recordResetRefs } from './internal/reset-refs.js';
import { resolveRevisionExpression } from './internal/revision-expression.js';

export type ResetMode = 'soft' | 'mixed' | 'hard';

export interface ResetOptions {
  readonly mode: ResetMode;
  readonly rev: string;
}

export interface ResetResult {
  readonly mode: ResetMode;
  readonly id: ObjectId;
  readonly branch: RefName | undefined;
}

/**
 * Reset HEAD (and optionally index/working tree) to `rev`.
 *
 * - `soft`: HEAD only.
 * - `mixed`: HEAD + rebuild the index from the target commit's tree
 *  (stat-cache donor strategy preserves cache for unchanged paths —
 * ). Working tree is NOT touched.
 * - `hard`: HEAD + index + working tree — materialise the target tree onto
 *  the working tree with `force: true`, then commit the post-write
 *  index entries. Bare repos are rejected upfront.
 *
 * Ordering: working tree → index → HEAD. The index lock wraps both the
 * working-tree write AND the index commit, matching tightened
 * pattern. A crash between the index commit and HEAD update leaves the index
 * ahead of HEAD — same recoverable hazard as canonical git.
 */
export const reset = async (ctx: Context, opts: ResetOptions): Promise<ResetResult> => {
  await assertOperationalRepository(ctx);
  if (opts.mode === 'hard') requireWorkTree(ctx, 'reset --hard');
  // `is_bare_repository()`-keyed, not work-tree-keyed: a bare-flagged repo
  // opened with an explicit work tree (`--work-tree` over `core.bare=true`)
  // still refuses a mixed reset, matching git — `reset --hard` above is the
  // work-tree question, this is the bareness question, and they disagree in
  // that shape.
  if (opts.mode === 'mixed' && ctx.layout.bare) throw bareRepository('reset --mixed');
  const id = await resolveTarget(ctx, opts.rev);
  if (opts.mode === 'soft') await assertNotInTheMiddleOfAMerge(ctx);

  if (opts.mode === 'mixed') {
    await rebuildIndexFromCommit(ctx, id);
  } else if (opts.mode === 'hard') {
    await hardResetFromCommit(ctx, id, opts.rev);
  }

  const head = await readHeadRaw(ctx);
  const branch = head.kind === 'symbolic' ? head.target : undefined;
  await recordResetRefs(ctx, id, opts.rev);
  return { mode: opts.mode, id, branch };
};

/**
 * git's `die_if_unmerged_cache`: a soft reset keeps the index, so it refuses
 * while `MERGE_HEAD` stands or the index still holds a conflict.
 */
const assertNotInTheMiddleOfAMerge = async (ctx: Context): Promise<void> => {
  const merging = await ctx.fs.exists(`${ctx.layout.gitDir}/${MERGE_HEAD}`);
  if (merging || hasUnmergedEntry(await readIndex(ctx))) throw operationInProgress(MERGE);
};

const hasUnmergedEntry = (index: GitIndex): boolean =>
  index.entries.some((entry) => entry.flags.stage !== 0);

const rebuildIndexFromCommit = async (ctx: Context, commitId: ObjectId): Promise<void> => {
  const commit = await readObject(ctx, commitId);
  if (commit.type !== 'commit') {
    throw unexpectedObjectType('commit', commit.type, commitId);
  }
  // loadSparseLookup is a pure config/pattern-file read — no index lock
  // needed. A defined matcher decides the bit of a path the index did not hold;
  // `undefined` ⇒ sparse inactive.
  const matcher = await loadSparseLookup(ctx);
  // Acquire the index lock BEFORE reading the index. A concurrent writer
  // (another reset, add, rm…) between read and commit would otherwise let
  // the donor map go stale, producing a result that reflects neither the
  // pre- nor the post-reset state.
  const lock = await acquireIndexLock(ctx);
  try {
    const currentIndex = await readIndex(ctx);
    const rebuilt = await buildIndexFromTree(ctx, {
      targetTree: commit.data.tree,
      currentIndex,
    });
    const judging = await withEntryKinds(ctx, 'reset', matcher, [rebuilt]);
    const newEntries = applyResetSkipWorktree(rebuilt, currentIndex, judging);
    // --mixed always replaces the whole index with the rebuilt projection, so
    // the commit is unconditional — unlike --hard, which can skip it when the
    // materialise wrote and deleted nothing.
    await commitRefreshed(ctx, lock, { ...currentIndex, entries: newEntries });
  } finally {
    await lock.release();
  }
};

/** git's mixed reset refreshes the rebuilt index before its unconditional write; with no work tree it only writes. */
const commitRefreshed = (ctx: Context, lock: IndexLock, rebuilt: GitIndex): Promise<void> => {
  if (ctx.layout.workDir === undefined) return lock.commit(rebuilt.entries, 'update');
  return withFilterProcessPool(ctx, async () => {
    const { currentIndex, verified } = await refreshedIndex(ctx, rebuilt);
    // Stryker disable next-line ObjectLiteral: equivalent — `verified` only spares the racy smudge a re-read of paths the refresh just found unchanged
    await lock.commit(currentIndex.entries, 'update', { verified });
  });
};

const hardResetFromCommit = async (
  ctx: Context,
  commitId: ObjectId,
  rev: string,
): Promise<void> => {
  const commit = await readObject(ctx, commitId);
  if (commit.type !== 'commit') {
    throw unexpectedObjectType('commit', commit.type, commitId);
  }
  // Same lock-first ordering as the mixed path. The lock wraps
  // the working-tree materialise too, so a concurrent index writer is
  // serialised for the entire hard-reset transaction. This intentionally
  // diverges from.1 checkout's lock-around-commit-only pattern,
  // which has a known TOCTOU window between `readIndex` and `acquireIndexLock`.
  // Tightening checkout's lock pattern is captured as a follow-up in
  // `the backlog`
  //
  // The index commit uses materializeTree's `newIndexEntries` (post-write
  // lstat-derived stats), not buildIndexFromTree's donor stats — donor stats
  // would be stale for files we just rewrote.
  //
  // loadSparseMatcher is a pure config/pattern-file read — no lock needed.
  const matcher = await loadSparseMatcher(ctx);
  const lock = await acquireIndexLock(ctx);
  try {
    const currentIndex = await readIndex(ctx);
    const result = await narrowedToFirstPath(
      async () =>
        materializeTreeJudging(
          ctx,
          {
            targetTree: commit.data.tree,
            currentIndex,
            force: true,
            // git rewrites only the entries whose stat is stale; a dirty file whose index entry
            // matches the target is stale, so it is rewritten and a clean one is left alone.
            forceRewriteAll: true,
            // A conflicted path is reset to the target; one the target lacks is removed.
            unmergedPaths: 'reset',
            checkoutMetadata: await checkoutMetadataFor(ctx, rev, commitId),
            // A defined matcher restricts materialisation to in-pattern files;
            // excluded target paths become synthesised skip-worktree index entries.
            // `exactOptionalPropertyTypes`: spread `sparse` only when defined.
            ...(matcher !== undefined ? { sparse: matcher } : {}),
          },
          'oneway',
        ),
      workingTreeDirty,
    );
    // git writes the index on every hard reset, even when nothing was rewritten: the write
    // drops the extensions a fresh index does not carry and primes the cache tree.
    await lock.commit(result.newIndexEntries, 'replace', { verified: result.verified });
  } finally {
    await lock.release();
  }
};

/**
 * git's `get_oid_committish` read of the target, then `lookup_commit_reference`:
 * any revision expression, an annotated tag peeled to the commit it names.
 * A target naming no commit refuses, keeping the id as resolved.
 */
const resolveTarget = async (ctx: Context, target: string): Promise<ObjectId> => {
  // git reads the argument twice — once to tell a revision from a path, then
  // to resolve it — so every warning the ladder prints, it prints twice.
  await resolveRevisionExpression(ctx, target);
  const id = await resolveRevisionExpression(ctx, target);
  if (id === undefined) throw revparseUnresolved(target);
  const { id: commit, result } = await peelChain(ctx, id, readObject, tagHop);
  if (result.type !== 'commit') throw unexpectedObjectType('commit', result.type, id);
  return commit;
};
