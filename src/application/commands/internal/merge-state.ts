/**
 * Persisted merge-state writers.
 *
 * `.git/MERGE_HEAD`, `.git/MERGE_MODE`, `.git/MERGE_MSG` and the `ORIG_HEAD`
 * root ref are the canonical git markers that record "a merge is in progress". `merge`
 * writes them when conflicts are detected; `commit` reads MERGE_HEAD (and
 * MERGE_MODE) for the parents; `branch-state.ts` removes them.
 *
 * Symmetric with `repo-state.ts` which reads these markers via
 * `assertNoPendingOperation`. See `R-027`
 * for the load-bearing write order.
 *
 * @writes
 *   surface: merge
 *   kind:    byte-identical
 *   format:  git-merge-state-files
 */

import type { ObjectId, RefName } from '../../../domain/objects/index.js';
import { ObjectId as ObjectIdFactory } from '../../../domain/objects/index.js';
import {
  MERGE_HEAD,
  MERGE_MODE,
  MERGE_MSG,
  ORIG_HEAD,
  SQUASH_MSG,
} from '../../../domain/refs/state-files.js';
import type { Context } from '../../../ports/context.js';
import { readEscapedText, writeEscapedText } from '../../primitives/internal/escaped-text-file.js';
import { removeIfPresent } from '../../primitives/internal/fs-probes.js';
import { deleteRootRef, readRootRef, writeRootRef } from '../../primitives/internal/root-ref.js';
import { clearCherryPickHead } from './cherry-pick-state.js';

const mergeHeadPath = (ctx: Context): string => `${ctx.layout.gitDir}/${MERGE_HEAD}`;
const mergeMsgPath = (ctx: Context): string => `${ctx.layout.gitDir}/${MERGE_MSG}`;
const squashMsgPath = (ctx: Context): string => `${ctx.layout.gitDir}/${SQUASH_MSG}`;
const mergeModePath = (ctx: Context): string => `${ctx.layout.gitDir}/${MERGE_MODE}`;

/** git's `MERGE_MODE` content: `no-ff` under `--no-ff`, else empty. */
export type MergeMode = '' | typeof NO_FAST_FORWARD;

const NO_FAST_FORWARD = 'no-ff';
const ORIG_HEAD_REF = ORIG_HEAD as RefName;

/** Write `.git/MERGE_HEAD` for a two-head merge: git's `do_merge` writes the id without a line feed. */
export const writeMergeHead = async (ctx: Context, targetId: ObjectId): Promise<void> => {
  await ctx.fs.writeUtf8(mergeHeadPath(ctx), targetId);
};

/** Write `.git/MERGE_HEAD`: each head merged's commit id + LF, in merge order. */
export const writeMergeHeads = async (
  ctx: Context,
  targetIds: ReadonlyArray<ObjectId>,
): Promise<void> => {
  await ctx.fs.writeUtf8(mergeHeadPath(ctx), targetIds.map((id) => `${id}\n`).join(''));
};

/** Write `.git/MERGE_MODE`: whether the stopped merge refused to fast-forward. */
export const writeMergeMode = async (
  ctx: Context,
  fastForward: 'only' | 'never' | 'allow' | undefined,
): Promise<void> => {
  const mode: MergeMode = fastForward === 'never' ? NO_FAST_FORWARD : '';
  await ctx.fs.writeUtf8(mergeModePath(ctx), mode);
};

/** Whether `.git/MERGE_MODE` reads exactly `no-ff` — the commit then keeps every parent. */
export const readsNoFastForward = async (ctx: Context): Promise<boolean> => {
  const path = mergeModePath(ctx);
  if (!(await ctx.fs.exists(path))) return false;
  return (await ctx.fs.readUtf8(path)) === NO_FAST_FORWARD;
};

/** Write `.git/MERGE_MSG` containing the merge message draft. */
export const writeMergeMsg = async (ctx: Context, message: string): Promise<void> => {
  await writeEscapedText(ctx, mergeMsgPath(ctx), message);
};

/** Drop `MERGE_HEAD`, `MERGE_MODE` and `MERGE_MSG` once the merge they describe is committed. */
export const clearMergeStopFiles = async (ctx: Context): Promise<void> => {
  for (const path of [mergeHeadPath(ctx), mergeModePath(ctx), mergeMsgPath(ctx)]) {
    await removeIfPresent(ctx.fs, path);
  }
};

/** Record the pre-merge HEAD commit in the `ORIG_HEAD` root ref. */
export const writeOrigHead = (ctx: Context, oldHeadId: ObjectId): Promise<void> =>
  writeRootRef(ctx, ORIG_HEAD_REF, oldHeadId);

/** Drop the `ORIG_HEAD` root ref. Idempotent — missing is not an error. */
export const clearOrigHead = (ctx: Context): Promise<void> => deleteRootRef(ctx, ORIG_HEAD_REF);

/**
 * Read every `.git/MERGE_HEAD` line — one per head merged, in merge order —
 * or `undefined` when the file is absent or empty. Each line is validated via
 * the ObjectId factory: a corrupt MERGE_HEAD (mid-write crash) refuses with
 * INVALID_OBJECT_ID rather than produce a malformed parent.
 */
export const readMergeHeads = async (
  ctx: Context,
): Promise<ReadonlyArray<ObjectId> | undefined> => {
  const path = mergeHeadPath(ctx);
  if (!(await ctx.fs.exists(path))) return undefined;
  const lines = (await ctx.fs.readUtf8(path)).split('\n').map((line) => line.trim());
  const ids = lines.filter((line) => line.length > 0).map((line) => ObjectIdFactory.from(line));
  return ids.length === 0 ? undefined : ids;
};

/** What `MERGE_HEAD` resolves to as a ref — its first line — or `undefined` when absent. */
export const readMergeHead = async (ctx: Context): Promise<ObjectId | undefined> =>
  (await readMergeHeads(ctx))?.[0];

/**
 * The pre-merge commit `ORIG_HEAD` names, or `undefined` when it is absent or
 * broken (git's reading). Used by `mergeAbort` to restore the working tree,
 * index, and branch ref to the pre-merge commit.
 */
export const readOrigHead = (ctx: Context): Promise<ObjectId | undefined> =>
  readRootRef(ctx, ORIG_HEAD_REF);

/**
 * Read `.git/MERGE_MSG` and return its content, or `undefined` when
 * the file is absent. Used by `commit` as the default message when
 * resolving a merge.
 */
export const readMergeMsg = async (ctx: Context): Promise<string | undefined> => {
  const path = mergeMsgPath(ctx);
  if (!(await ctx.fs.exists(path))) return undefined;
  return readEscapedText(ctx, path);
};

/** Delete `.git/MERGE_MSG` only (cherry-pick / revert resolution). Idempotent. */
export const clearMergeMsg = async (ctx: Context): Promise<void> => {
  const path = mergeMsgPath(ctx);
  if (await ctx.fs.exists(path)) {
    await ctx.fs.rm(path);
  }
};

/** git's pick drops what a leftover merge or cherry-pick left; `MERGE_MODE` waits for the commit. */
export const clearLeftoverPickState = async (ctx: Context): Promise<void> => {
  await removeIfPresent(ctx.fs, mergeHeadPath(ctx));
  await clearCherryPickHead(ctx);
  await clearMergeMsg(ctx);
};

/** Read `.git/SQUASH_MSG`, or `undefined` when no `--squash` merge left one. */
export const readSquashMsg = async (ctx: Context): Promise<string | undefined> => {
  const path = squashMsgPath(ctx);
  if (!(await ctx.fs.exists(path))) return undefined;
  return readEscapedText(ctx, path);
};

/** git's `squash_message` file, which the commit concluding a `--squash` merge starts from. */
export const writeSquashMsg = async (ctx: Context, message: string): Promise<void> => {
  await writeEscapedText(ctx, squashMsgPath(ctx), message);
};

/** Delete `.git/SQUASH_MSG`. Idempotent. */
export const clearSquashMsg = async (ctx: Context): Promise<void> => {
  await removeIfPresent(ctx.fs, squashMsgPath(ctx));
};
