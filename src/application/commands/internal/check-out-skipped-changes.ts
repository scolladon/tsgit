import type { IndexEntry } from '../../../domain/git-index/index.js';
import {
  escapedPathOf,
  type IndexPathKey,
  indexPathKey,
} from '../../../domain/git-index/index-path-key.js';
import type { FilePath } from '../../../domain/objects/index.js';
import type { Context } from '../../../ports/context.js';
import { limiterFor } from '../../primitives/internal/concurrency.js';
import { lstatIfPresent } from '../../primitives/internal/fs-probes.js';
import { withStatData } from '../../primitives/internal/index-entry-from-stat.js';
import { joinPath } from '../../primitives/internal/join-working-tree-path.js';
import { lazily } from '../../primitives/internal/lazily.js';
import {
  type AttributeDirection,
  attributeBlobLookup,
  buildAttributeProvider,
} from '../../primitives/internal/read-gitattributes.js';
import { requireWorkTree } from '../../primitives/internal/repo-state.js';
import { stageTempFile } from '../../primitives/internal/stage-temp-file.js';
import {
  createWorkingTreeWriter,
  type WorkingTreeWriter,
} from '../../primitives/internal/write-converted-entry.js';
import { readSparseConfig } from '../../primitives/read-sparse-config.js';
import { readEolSettings } from '../../primitives/resolve-conversion.js';

const SIDE_COPY_INFIX = '.stash.';
const EMPTY = new Uint8Array(0);

/** A file a stash apply moved out of the way of a skipped change it checked out. */
export interface MovedAside {
  readonly path: FilePath;
  /** The path, then `.stash.` and 6 random characters, relative to the work tree. */
  readonly to: FilePath;
}

export interface CheckedOutSkipped {
  readonly entries: ReadonlyArray<IndexEntry>;
  readonly movedAside: ReadonlyArray<MovedAside>;
}

const writerWith = (ctx: Context, direction: AttributeDirection): WorkingTreeWriter =>
  createWorkingTreeWriter(ctx, {
    provider: lazily(() => buildAttributeProvider(ctx, direction)),
    settings: lazily(() => readEolSettings(ctx)),
    limiter: limiterFor(ctx, 'cpuBound'),
  });

const indexFirst = (merged: ReadonlyArray<IndexEntry>): AttributeDirection => ({
  kind: 'index-first',
  index: attributeBlobLookup(merged),
});

/** git's merge wrote a skipped path only when sparse checkout is off (the bit migrated); under sparse checkout the patterns hid it. */
const mergeWroteSkipped = async (ctx: Context): Promise<boolean> =>
  !(await readSparseConfig(ctx)).enabled;

/** git's unstage step moves the file standing at a path about to be checked out to `<path>.stash.XXXXXX`. */
const setAside = async (
  ctx: Context,
  writer: WorkingTreeWriter,
  entry: IndexEntry,
): Promise<MovedAside | undefined> => {
  const path = escapedPathOf(entry);
  await writer.writeBlob(path, entry.id, entry.mode);
  const full = joinPath(requireWorkTree(ctx, 'stash apply'), path);
  if ((await lstatIfPresent(ctx.fs, full)) === undefined) return undefined;
  const aside = await stageTempFile(ctx, full + SIDE_COPY_INFIX, EMPTY);
  await ctx.fs.rename(full, aside);
  return { path: entry.path, to: (entry.path + aside.slice(full.length)) as FilePath };
};

const byPath = (entries: ReadonlyArray<IndexEntry>): ReadonlyMap<IndexPathKey, IndexEntry> =>
  new Map(entries.map((e) => [indexPathKey(e), e]));

const withoutBit = (entry: IndexEntry): IndexEntry => ({
  ...entry,
  flags: { ...entry.flags, skipWorktree: false },
});

const wasPresent = (entry: IndexEntry, previous: ReadonlyMap<IndexPathKey, IndexEntry>): boolean =>
  previous.get(indexPathKey(entry))?.flags.skipWorktree === false;

const isChangedSkipped = (
  entry: IndexEntry,
  previous: ReadonlyMap<IndexPathKey, IndexEntry>,
): boolean => {
  if (!entry.flags.skipWorktree) return false;
  const was = previous.get(indexPathKey(entry));
  return was === undefined || was.id !== entry.id || was.mode !== entry.mode;
};

interface CheckoutScope {
  readonly ctx: Context;
  readonly checkout: WorkingTreeWriter;
  readonly merge: WorkingTreeWriter;
  readonly mergeWrote: () => Promise<boolean>;
}

const checkOutOne = async (
  scope: CheckoutScope,
  entry: IndexEntry,
): Promise<{ readonly entry: IndexEntry; readonly moved: MovedAside | undefined }> => {
  const moved = (await scope.mergeWrote())
    ? await setAside(scope.ctx, scope.merge, entry)
    : undefined;
  const stat = await scope.checkout.writeBlob(escapedPathOf(entry), entry.id, entry.mode);
  const present = withoutBit(entry);
  return { entry: stat === undefined ? present : withStatData(present, stat), moved };
};

/** git's unstage_changes_unless_new step 2: a path the merge changed but left skip-worktree is checked out and loses its bit. Both sides are stage-0 only: stash apply refuses an unmerged index and a clean merge leaves none. */
export const checkOutSkippedChanges = async (
  ctx: Context,
  merged: ReadonlyArray<IndexEntry>,
  before: ReadonlyArray<IndexEntry>,
): Promise<CheckedOutSkipped> => {
  const previous = byPath(before);
  const scope: CheckoutScope = {
    ctx,
    checkout: writerWith(ctx, indexFirst(merged)),
    merge: writerWith(ctx, indexFirst(merged)),
    mergeWrote: lazily(() => mergeWroteSkipped(ctx)),
  };
  const entries: IndexEntry[] = [];
  const movedAside: MovedAside[] = [];
  for (const entry of merged) {
    if (!isChangedSkipped(entry, previous)) {
      entries.push(entry);
      continue;
    }
    // The merge hid a present entry: git's merge already removed the file (a leaked CE_WT_REMOVE), so settling writes nothing.
    if (wasPresent(entry, previous)) {
      entries.push(withoutBit(entry));
      continue;
    }
    const done = await checkOutOne(scope, entry);
    entries.push(done.entry);
    if (done.moved !== undefined) movedAside.push(done.moved);
  }
  return { entries, movedAside };
};
