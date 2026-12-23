/**
 * Compute a commit's **patch-id** — the internal equivalence key `rebase` uses to
 * drop commits already present upstream (cherry-pick equivalents), git's default.
 *
 * The id replicates git's *equivalence semantics* (not its exact hex, which is
 * never persisted or observable — see R-231): the commit's introduced diff,
 * rendered by the byte-faithful unified-diff serializer, then canonicalised by
 * dropping the `@@` hunk headers (line numbers ignored), the `index <a>..<b>`
 * lines (base blob oids — which differ for an equivalent patch applied on a
 * different base) and the no-newline markers, and stripping the whitespace git
 * ignores. Two commits introducing the same change to the same path therefore
 * collide regardless of line offset. Bytes that are not UTF-8 are hashed as they are.
 *
 * Binary changes carry no textual hunks, so the diff text alone cannot tell two
 * binary patches apart; their blob oids are folded into the key (mirroring git's
 * binary patch-id path) so distinct binary content yields distinct ids. Which
 * changes are binary is the patch's own verdict: the `diff` attribute, then
 * `core.bigFileThreshold`, then the NUL sniff.
 */
import { mapChangePaths } from '../../domain/diff/change-path.js';
import type { DiffChange } from '../../domain/diff/index.js';
import {
  type DrivenPatchFile,
  isBinaryChange,
  renderPatchForId,
} from '../../domain/diff/patch-serializer.js';
import { encodeEscaped } from '../../domain/objects/encoding.js';
import type { FilePath, ObjectId } from '../../domain/objects/index.js';
import type { Context } from '../../ports/context.js';
import { diffTreesEscaped } from './diff-trees.js';
import { type DiffDriverReader, diffDriverReader } from './internal/diff-driver.js';
import { type HidesGitlink, withoutHiddenGitlinks } from './internal/hidden-gitlinks.js';
import { readCommitData } from './internal/read-commit-data.js';
import { materialisePatchFiles } from './materialise-patch-files.js';

/** git ignores these four and no other: any other character is part of the change. */
const GIT_WHITESPACE = /[ \t\r\n]/g;
const SKIPPED_PREFIXES = ['@@ ', 'index ', '\\ '];

const isSkippedLine = (line: string): boolean =>
  SKIPPED_PREFIXES.some((prefix) => line.startsWith(prefix));

/** Drop the line-number `@@` headers, the base-oid `index` lines and the
 *  `\ No newline at end of file` markers, then strip the whitespace git ignores —
 *  what is left distinguishes a change from an equivalent one.
 *  Walked one line at a time rather than `split`/`filter`/`map`/`join`, which
 *  holds every line AND every stripped line alongside the patch text: the peak
 *  is the text plus the kept output, not three copies of it. */
const canonicalise = (patchText: string): string => {
  // Stryker disable next-line ArrayDeclaration: equivalent — a seeded element is prepended to every canonicalisation alike, and the result is only ever hashed: a constant prefix keeps distinct canonical texts distinct, so which commits collide is unchanged, and no caller compares an id to a fixed value (the hex is never persisted or surfaced).
  const kept: string[] = [];
  let start = 0;
  // NOTE: this line's EqualityOperator mutant relaxing `<=` to `<` is equivalent: the only iteration it drops is the one at start === patchText.length, where indexOf finds no separator and the slice is empty — an empty line starts with no skipped prefix, so it is pushed onto `kept`, and an empty element cannot change `kept.join('')`. Left unannotated because the sibling `>` variant on this same line is a real, killed mutant, and Stryker's next-line disable can't distinguish variant from variant of the same mutator.
  while (start <= patchText.length) {
    const lineFeed = patchText.indexOf('\n', start);
    const end = lineFeed === -1 ? patchText.length : lineFeed;
    const line = patchText.slice(start, end);
    if (!isSkippedLine(line)) {
      kept.push(line.replace(GIT_WHITESPACE, ''));
    }
    start = end + 1;
  }
  return kept.join('');
};

/** Both blob oids carried by a change, in old→new order (absent side → empty). */
const oidsOf = (change: DiffChange): string => {
  const old = 'oldId' in change ? change.oldId : '';
  const next = 'newId' in change && change.newId !== undefined ? change.newId : '';
  return `${old}${next}`;
};

/** git strips a path as it strips a line: the name itself, before it is quoted, not its spelling. */
const withoutWhitespace = (path: FilePath): FilePath =>
  path.replace(GIT_WHITESPACE, '') as FilePath;

const binaryKeyOf = (files: ReadonlyArray<DrivenPatchFile>): string => {
  const oids = files.filter(isBinaryChange).map((f) => oidsOf(f.change));
  // Stryker disable next-line StringLiteral: equivalent — the separator only sits between per-file oid strings, and the canonical text already fixes each file's change type (hence every oidsOf length), so any separator re-splits the concatenation identically and the equivalence relation is unchanged.
  return oids.join('');
};

/** What a walk computing many patch ids shares between them. */
export interface PatchIdShared {
  readonly drivers: DiffDriverReader;
  /** The gitlinks of ignored submodules are no part of a change. */
  readonly hidesGitlink: HidesGitlink;
}

const hidesNone: HidesGitlink = async () => false;

export const computePatchId = async (
  ctx: Context,
  commitId: ObjectId,
  { drivers, hidesGitlink }: PatchIdShared = {
    drivers: diffDriverReader(ctx),
    hidesGitlink: hidesNone,
  },
): Promise<string> => {
  const cData = await readCommitData(ctx, commitId);
  const parentId = cData.parents[0];
  const parentTree =
    parentId !== undefined ? (await readCommitData(ctx, parentId)).tree : undefined;
  // git's patch-id is a recursive diff: a commit touching a nested file must
  // surface per-file hunks, not a tree-oid change that patch hydration rejects.
  const { changes } = await diffTreesEscaped(ctx, parentTree, cData.tree);
  const listed = await withoutHiddenGitlinks(changes, hidesGitlink);
  // Attributes match the path as recorded, so whitespace is stripped only once they are read.
  const driven = await drivers.drive(await materialisePatchFiles(ctx, listed));
  // git takes an id by no driver's algorithm, and drops the hunk headers a heading would sit on.
  const files = driven.map(({ heading, addedHeading, algorithm, ...file }) => ({
    ...file,
    change: mapChangePaths(file.change, withoutWhitespace),
  }));
  const text = renderPatchForId(files);
  return ctx.hash.hashHex(encodeEscaped(canonicalise(text) + binaryKeyOf(files)));
};
