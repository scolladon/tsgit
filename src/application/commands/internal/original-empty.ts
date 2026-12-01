import type { CommitData } from '../../../domain/objects/commit.js';
import { emptyTreeOid, type ObjectId } from '../../../domain/objects/index.js';
import type { Context } from '../../../ports/context.js';
import { readCommitData, treeOf } from './history-rewrite.js';

/** git's `is_original_commit_empty`: the tree equals the first parent's (or the empty tree). */
export const isOriginallyEmpty = async (ctx: Context, data: CommitData): Promise<boolean> => {
  const parent: ObjectId | undefined = data.parents[0];
  const parentTree =
    parent !== undefined ? await treeOf(ctx, parent) : emptyTreeOid(ctx.hashConfig);
  return data.tree === parentTree;
};

interface Previous {
  readonly oid: ObjectId;
  readonly tree: ObjectId;
}

// A range is walked oldest first, so a commit's parent is usually the previous one, whose tree is
// already read: reuse it rather than reading the parent again.
const isEmptyAfter = (
  ctx: Context,
  data: CommitData,
  previous: Previous | undefined,
): Promise<boolean> =>
  previous !== undefined && data.parents[0] === previous.oid
    ? Promise.resolve(data.tree === previous.tree)
    : isOriginallyEmpty(ctx, data);

export const originallyEmptyOids = async (
  ctx: Context,
  oids: ReadonlyArray<ObjectId>,
): Promise<ReadonlySet<ObjectId>> => {
  const empty = new Set<ObjectId>();
  let previous: Previous | undefined;
  for (const oid of oids) {
    const data = await readCommitData(ctx, oid);
    if (await isEmptyAfter(ctx, data, previous)) {
      empty.add(oid);
    }
    previous = { oid, tree: data.tree };
  }
  return empty;
};
