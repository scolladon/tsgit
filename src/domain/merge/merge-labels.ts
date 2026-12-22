import type { ObjectId } from '../objects/object-id.js';

/**
 * Conflict labels. The domain takes a replayed commit's abbreviated id as text:
 * its length depends on the object database, so the application sizes it.
 */

/**
 * The three conflict labels for a content merge, shared by the built-in markers
 * (`ours` on `<<<<<<<`, `theirs` on `>>>>>>>`) and an external merge driver
 * (`%X` = ours, `%Y` = theirs, `%S` = base). The base label also names the
 * ancestor section of a diff3 conflict.
 */
export interface MergeLabels {
  readonly ours: string;
  readonly theirs: string;
  readonly base: string;
}

const HEAD = 'HEAD';
const ABBREV_LENGTH = 7;

/** git's fixed 7-char abbreviation (R-169 — no object-DB walk to auto-extend). */
export const abbreviateOid = (oid: ObjectId): string => oid.slice(0, ABBREV_LENGTH);

/** git's `<abbrev> (<subject>)` — `find_commit_subject` joined to the short oid. */
const commitLabel = (abbrev: string, subject: string): string => `${abbrev} (${subject})`;

const parentOf = (label: string): string => `parent of ${label}`;

/**
 * Labels for replaying a commit forward (cherry-pick, rebase): theirs is the
 * replayed commit, base is its parent.
 */
export const replayLabels = (abbrev: string, subject: string): MergeLabels => {
  const label = commitLabel(abbrev, subject);
  return { ours: HEAD, theirs: label, base: parentOf(label) };
};

/**
 * Labels for reverting a commit (the inverse of {@link replayLabels}): theirs is
 * the parent, base is the commit being undone.
 */
export const revertLabels = (abbrev: string, subject: string): MergeLabels => {
  const label = commitLabel(abbrev, subject);
  return { ours: HEAD, theirs: parentOf(label), base: label };
};

/**
 * Labels for a `merge`: theirs is the rev argument verbatim (git does not
 * normalise it), base is the abbreviated merge base (empty when there is none).
 */
export const mergeLabels = (revName: string, base: ObjectId | undefined): MergeLabels =>
  mergeLabelsWithBase(revName, base !== undefined ? abbreviateOid(base) : '');

/** {@link mergeLabels} for a base that is not one commit: its label is given, not derived. */
export const mergeLabelsWithBase = (revName: string, baseLabel: string): MergeLabels => ({
  ours: HEAD,
  theirs: revName,
  base: baseLabel,
});

/** git's fixed labels for a `stash` apply/pop conflict. */
export const STASH_LABELS: MergeLabels = {
  ours: 'Updated upstream',
  theirs: 'Stashed changes',
  base: 'Stash base',
};

/**
 * Fallback labels for a content merge whose caller supplies none — the same
 * `ours`/`theirs` defaults `writeConflictMarkers` already uses. Every live
 * operation passes real labels; this only covers direct primitive callers.
 */
export const DEFAULT_MERGE_LABELS: MergeLabels = { ours: 'ours', theirs: 'theirs', base: '' };

/** The ancestor label git gives a merge with no merge base. */
export const EMPTY_TREE_LABEL = 'empty tree';

/** The ancestor label git gives a base that is itself a merge of several merge bases. */
export const MERGED_COMMON_ANCESTORS = 'merged common ancestors';

/** The side labels git names the two branches of an inner merge of merge bases. */
export const INNER_LABELS = {
  ours: 'Temporary merge branch 1',
  theirs: 'Temporary merge branch 2',
} as const;
