import fc from 'fast-check';
import type { FlatTreeEntry } from '../../../../src/domain/diff/flat-tree.js';
import type { FileMode, ObjectId } from '../../../../src/domain/objects/index.js';
import { FILE_MODE } from '../../../../src/domain/objects/index.js';

export interface ThreeWay {
  readonly base: string;
  readonly ours: string;
  readonly theirs: string;
}

// Replacement lines drawn from a tiny alphabet so sides frequently share content
// (exercising prefix/suffix trimming) and frequently collide (exercising conflicts).
const arbTag = (): fc.Arbitrary<string> => fc.constantFrom('p\n', 'q\n', 'r\n', 's\n');

const baseOf = (n: number): ReadonlyArray<string> => Array.from({ length: n }, (_, i) => `b${i}\n`);

const applyDecisions = (
  base: ReadonlyArray<string>,
  decisions: ReadonlyArray<string | null>,
  predicate: (index: number) => boolean,
): string => base.map((line, i) => (predicate(i) ? (decisions[i] ?? line) : line)).join('');

/**
 * A 3-way input where each side independently keeps or replaces each base line.
 * Overlapping replacements at the same index produce conflict regions; matching
 * keeps produce shared context. Always non-binary and small (never degrades).
 */
export const arbThreeWay = (): fc.Arbitrary<ThreeWay> =>
  fc.integer({ min: 1, max: 10 }).chain((n) => {
    const base = baseOf(n);
    const side = (): fc.Arbitrary<ReadonlyArray<string | null>> =>
      fc.array(fc.option(arbTag(), { nil: null }), { minLength: n, maxLength: n });
    return fc.record({ ours: side(), theirs: side() }).map(({ ours, theirs }) => ({
      base: base.join(''),
      ours: applyDecisions(base, ours, () => true),
      theirs: applyDecisions(base, theirs, () => true),
    }));
  });

/**
 * A 3-way input where ours edits only the lines before `mid` and theirs only
 * the lines after it, leaving the line at `mid` itself untouched by either
 * side. That untouched line is a real base line separating the two edit
 * scripts, so git's `xdl_do_merge` sees them as genuinely disjoint (its
 * separateness test, `i1 + chg1 < other.i1`, needs a line of slack — two
 * ranges that merely touch at a shared boundary still conflict).
 */
export const arbDisjointThreeWay = (): fc.Arbitrary<ThreeWay> =>
  fc.integer({ min: 3, max: 10 }).chain((n) => {
    const base = baseOf(n);
    const mid = Math.floor(n / 2);
    return fc
      .record({
        ours: fc.array(fc.option(arbTag(), { nil: null }), { minLength: n, maxLength: n }),
        theirs: fc.array(fc.option(arbTag(), { nil: null }), { minLength: n, maxLength: n }),
      })
      .map(({ ours, theirs }) => ({
        base: base.join(''),
        ours: applyDecisions(base, ours, (i) => i < mid),
        theirs: applyDecisions(base, theirs, (i) => i > mid),
      }));
  });

export interface UniquePathInput {
  readonly base: string;
  readonly label: string;
  readonly stem: string;
  readonly reserved: Set<string>;
}

/**
 * An input for the rename-target prober: a slash-free base path and label
 * (flattenLabel is identity without slashes), and a reserved set drawn from an
 * 11-bit mask — bit 10 occupies the stem itself, bits 0–9 occupy stem_0…stem_9.
 * Leaving the stem free keeps the "returns the stem" branch live.
 */
export const arbUniquePathInput = (): fc.Arbitrary<UniquePathInput> =>
  fc
    .record({
      base: fc.stringMatching(/^[a-z][a-z0-9-]{0,8}$/),
      label: fc.stringMatching(/^[a-z][a-z0-9]{0,7}$/),
      mask: fc.integer({ min: 0, max: 2047 }),
    })
    .map(({ base, label, mask }) => {
      const stem = `${base}~${label}`;
      const reserved = new Set<string>();
      if (mask & 1024) reserved.add(stem);
      for (let k = 0; k < 10; k++) {
        if (mask & (1 << k)) {
          reserved.add(`${stem}_${k}`);
        }
      }
      return { base, label, stem, reserved };
    });

export interface MergeSides {
  readonly base: FlatTreeEntry | undefined;
  readonly ours: FlatTreeEntry;
  readonly theirs: FlatTreeEntry;
}

const SIDE_MODES: ReadonlyArray<FileMode> = [FILE_MODE.REGULAR, FILE_MODE.EXECUTABLE];
const BASE_MODES: ReadonlyArray<FileMode> = [
  FILE_MODE.REGULAR,
  FILE_MODE.EXECUTABLE,
  FILE_MODE.SYMLINK,
];
const arbBlobId = (): fc.Arbitrary<ObjectId> =>
  fc.constantFrom('a', 'b', 'c', 'd').map((digit) => digit.repeat(40) as ObjectId);

// Each shape names which of (base, ours, theirs) share the first id; the others hold the second.
const AGREEMENTS: ReadonlyArray<readonly [boolean, boolean, boolean]> = [
  [true, true, true],
  [true, true, false],
  [true, false, true],
  [true, false, false],
];

/**
 * Both sides hold one kind, the base is optional and of any kind, and two of
 * the three blob ids agree, so the ids alone settle the path.
 */
export const arbMergeSides = (): fc.Arbitrary<MergeSides> =>
  fc
    .record({
      first: arbBlobId(),
      second: arbBlobId(),
      agreement: fc.constantFrom(...AGREEMENTS),
      withBase: fc.boolean(),
      baseMode: fc.constantFrom(...BASE_MODES),
      ourMode: fc.constantFrom(...SIDE_MODES),
      theirMode: fc.constantFrom(...SIDE_MODES),
    })
    .filter(({ first, second }) => first !== second)
    .map(({ first, second, agreement, withBase, baseMode, ourMode, theirMode }) => {
      const pick = (agrees: boolean): ObjectId => (agrees ? first : second);
      const [baseAgrees, oursAgrees, theirsAgrees] = agreement;
      return withBase
        ? {
            base: { id: pick(baseAgrees), mode: baseMode },
            ours: { id: pick(oursAgrees), mode: ourMode },
            theirs: { id: pick(theirsAgrees), mode: theirMode },
          }
        : {
            base: undefined,
            ours: { id: first, mode: ourMode },
            theirs: { id: first, mode: theirMode },
          };
    });
