/** Stashes as git writes them, whose parts can hold names that are not UTF-8. */
import { createCommit } from '../../../../src/application/primitives/create-commit.js';
import { hashBlob } from '../../../../src/application/primitives/hash-blob.js';
import { stage0Entry } from '../../../../src/application/primitives/internal/synthetic-index-entry.js';
import { readIndex } from '../../../../src/application/primitives/read-index.js';
import { resolveRef } from '../../../../src/application/primitives/resolve-ref.js';
import { pushStashRef } from '../../../../src/application/primitives/stash-ref.js';
import { synthesizeTreeFromIndex } from '../../../../src/application/primitives/synthesize-tree-from-index.js';
import type { IndexEntry } from '../../../../src/domain/git-index/index.js';
import {
  escapedPathOf,
  indexPathOfEscaped,
  pathBytesOf,
} from '../../../../src/domain/git-index/index-path-key.js';
import { compareBytes, encode } from '../../../../src/domain/objects/encoding.js';
import { FILE_MODE, type FileMode } from '../../../../src/domain/objects/index.js';
import type { FilePath, ObjectId, RefName } from '../../../../src/domain/objects/object-id.js';
import type { Context } from '../../../../src/ports/context.js';
import { replaceIndexEntries } from './raw-name-before-removal-fixtures.js';
import { SUBMODULE_AUTHOR as AUTHOR } from './submodule-fixtures.js';

type Files = Readonly<Record<string, string>>;

/** What each part holds beyond the commit it was made on; the untracked part holds its files alone. */
export interface StashParts {
  readonly working?: Files;
  readonly index?: Files;
  readonly untracked?: Files;
}

/** Content that starts so makes its file executable. */
const SHEBANG = '#!';
/** Content that starts so is a link to what follows. */
const ARROW = '->';

const modeOf = (content: string): FileMode => {
  if (content.startsWith(ARROW)) return FILE_MODE.SYMLINK;
  return content.startsWith(SHEBANG) ? FILE_MODE.EXECUTABLE : FILE_MODE.REGULAR;
};

const entryOf = async (ctx: Context, path: string, content: string): Promise<IndexEntry> => ({
  ...stage0Entry(
    path as FilePath,
    await hashBlob(ctx, encode(content.replace(/^->/, '')), { write: true }),
    modeOf(content),
  ),
  ...indexPathOfEscaped(path as FilePath),
});

const treeOver = async (
  ctx: Context,
  base: ReadonlyArray<IndexEntry>,
  files: Files = {},
): Promise<ObjectId> => {
  const kept = base.filter((entry) => files[escapedPathOf(entry)] === undefined);
  const added = await Promise.all(
    Object.entries(files).map(([path, content]) => entryOf(ctx, path, content)),
  );
  const entries = [...kept, ...added].sort((a, b) => compareBytes(pathBytesOf(a), pathBytesOf(b)));
  return synthesizeTreeFromIndex(ctx, entries);
};

/** Stages `content` at a path `add` cannot name. */
export const stageAt = async (ctx: Context, path: string, content: string): Promise<void> => {
  const { entries } = await readIndex(ctx);
  const others = entries.filter((entry) => escapedPathOf(entry) !== path);
  await replaceIndexEntries(ctx, [...others, await entryOf(ctx, path, content)]);
};

/** The stash commit, which no ref names yet. */
export const writeStash = async (ctx: Context, parts: StashParts): Promise<ObjectId> => {
  const head = await resolveRef(ctx, 'HEAD' as RefName);
  const { entries } = await readIndex(ctx);
  const store = (tree: ObjectId, parents: ReadonlyArray<ObjectId>): Promise<ObjectId> =>
    createCommit(ctx, {
      tree,
      parents,
      author: AUTHOR,
      committer: AUTHOR,
      message: 'stash',
      extraHeaders: [],
    });
  const index = await store(await treeOver(ctx, entries, parts.index), [head]);
  const untracked =
    parts.untracked === undefined
      ? []
      : [await store(await treeOver(ctx, [], parts.untracked), [])];
  return store(await treeOver(ctx, entries, parts.working), [head, index, ...untracked]);
};

/** The same, at the top of the stash list. */
export const storeStash = async (ctx: Context, parts: StashParts): Promise<ObjectId> => {
  const stash = await writeStash(ctx, parts);
  await pushStashRef(ctx, stash, 'stash');
  return stash;
};
