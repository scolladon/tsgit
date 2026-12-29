/**
 * Persisted single-pick state for `cherry-pick`. The `CHERRY_PICK_HEAD` root ref records
 * the commit currently being picked; it is the parallel of `.git/MERGE_HEAD` but
 * is **never** promoted to a second parent (cherry-pick stays single-parent).
 * `commit` reads it to allow the resolving commit and clears it on success.
 * `MERGE_MSG` is shared with the merge machine (`internal/merge-state.ts`).
 */
import { sortedRecordedPaths } from '../../../domain/diff/index.js';
import type { MergeConflict } from '../../../domain/merge/index.js';
import { skipLeadingBlankLines } from '../../../domain/objects/commit-message.js';
import type { FilePath, ObjectId, RefName } from '../../../domain/objects/index.js';
import { cutLine } from '../../../domain/pretty/trailers.js';
import { CHERRY_PICK_HEAD } from '../../../domain/refs/state-files.js';
import type { SequencerCleanup } from '../../../domain/sequencer/index.js';
import type { Context } from '../../../ports/context.js';
import { deleteRootRef, readRootRef, writeRootRef } from '../../primitives/internal/root-ref.js';

const CHERRY_PICK_HEAD_REF = CHERRY_PICK_HEAD as RefName;

/** Record the picked commit in `CHERRY_PICK_HEAD`. */
export const writeCherryPickHead = (ctx: Context, pickedId: ObjectId): Promise<void> =>
  writeRootRef(ctx, CHERRY_PICK_HEAD_REF, pickedId);

/** The picked commit id, or `undefined` when `CHERRY_PICK_HEAD` is absent or broken (git's reading). */
export const readCherryPickHead = (ctx: Context): Promise<ObjectId | undefined> =>
  readRootRef(ctx, CHERRY_PICK_HEAD_REF);

/** Drop `CHERRY_PICK_HEAD`. Idempotent — missing is not an error. */
export const clearCherryPickHead = (ctx: Context): Promise<void> =>
  deleteRootRef(ctx, CHERRY_PICK_HEAD_REF);

/**
 * The `MERGE_MSG` draft of a conflicted replay: the source message as it is, its
 * leading blank lines aside, then a LF and the `# Conflicts:` block. A message
 * with no final LF therefore gets no blank line before the block.
 */
export const conflictMergeMsg = (
  draft: string,
  paths: ReadonlyArray<FilePath>,
  cleanup?: SequencerCleanup,
): string => `${skipLeadingBlankLines(draft)}${conflictsHint(paths, cleanup)}`;

/** git comments line by line, so a newline inside a path cannot leak it into the message. */
const commentLine = (line: string): string =>
  line === '' || line.startsWith('\t') ? `#${line}\n` : `# ${line}\n`;

const commentedPath = (path: FilePath): string => `\t${path}`.split('\n').map(commentLine).join('');

/** What goes above the block under `scissors`. The whole block uses `#`, where git follows `core.commentChar`. */
const scissorsPreamble = (): string =>
  `${cutLine()}# Do not modify or remove the line above.\n# Everything below it will be ignored.\n#\n`;

/** git's `append_conflicts_hint`: a blank line, the cut line under `scissors`, the `# Conflicts:` block. */
export const conflictsHint = (
  paths: ReadonlyArray<FilePath>,
  cleanup?: SequencerCleanup,
): string => {
  const preamble = cleanup === 'scissors' ? scissorsPreamble() : '';
  return `\n${preamble}# Conflicts:\n${paths.map(commentedPath).join('')}`;
};

/**
 * The draft as it is, with git's `# Conflicts:` block when the replay stopped on some: a blank line
 * that opens the draft is the one above an `-x` footer on an empty message.
 */
export const withConflictBlock = (
  draft: string,
  conflicts: ReadonlyArray<MergeConflict> | undefined,
  cleanup: SequencerCleanup | undefined,
): string =>
  conflicts !== undefined
    ? `${draft}${conflictsHint(sortedRecordedPaths(conflicts), cleanup)}`
    : draft;
