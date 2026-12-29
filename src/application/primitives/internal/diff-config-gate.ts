import type { FilePath } from '../../../domain/objects/object-id.js';
import type { Context } from '../../../ports/context.js';
import {
  type DiffKeyRefusal,
  findFirstInvalidBooleanInSection,
  findFirstInvalidDiffAlgorithm,
  findFirstInvalidDiffBinary,
  findFirstInvalidIgnoreSubmodules,
  findFirstInvalidIndentHeuristic,
  findFirstInvalidRenameLimit,
  findFirstInvalidRenames,
  findFirstInvalidSuppressBlankEmpty,
  findFirstStatusRenameRefusal,
  findFirstValuelessEntry,
  findFirstValuelessInSection,
} from '../config-read.js';
import {
  assertOperationalRepositoryWithFinders,
  type EagerCandidate,
  type FinderGate,
  firstRefusal,
  pickLowerLine,
  type RefusalFinder,
  throwEagerCandidate,
  toCandidate,
} from './repo-state.js';

export type DiffConfigClass =
  'none' | 'userdiff' | 'blame' | 'basic' | 'sequencer' | 'ui' | 'status';

export interface DiffConfigGate {
  readonly diff: DiffConfigClass;
  readonly workTree?: string;
  readonly settingsFirst?: true;
  readonly order?: 'race' | 'after-eager';
}

const USERDIFF_STRING_KEYS: ReadonlyArray<string> = [
  'textconv',
  'command',
  'funcname',
  'xfuncname',
  'wordregex',
  'algorithm',
];

const DRIVER_BOOLEAN_KEYS: ReadonlyArray<string> = ['cachetextconv', 'trustexitcode'];

const adapt =
  (find: (ctx: Context) => Promise<DiffKeyRefusal | undefined>): RefusalFinder =>
  async (ctx) =>
    toCandidate(await find(ctx));

/**
 * git's `userdiff_config`: a `[diff "<driver>"]` string key dies valueless and a
 * boolean key dies on a value its grammar refuses. A subsectionless `[diff]`
 * entry is not a driver key, so only subsectioned entries can refuse here.
 */
const userdiff: RefusalFinder = async (ctx) => {
  const subsectioned = { requireSubsection: true };
  const [valueless, boolDiff, diffBinary] = await Promise.all([
    findFirstValuelessInSection(ctx, 'diff', USERDIFF_STRING_KEYS, subsectioned),
    findFirstInvalidBooleanInSection(ctx, 'diff', DRIVER_BOOLEAN_KEYS, subsectioned),
    findFirstInvalidDiffBinary(ctx),
  ]);
  return [
    valueless === undefined
      ? undefined
      : ({ kind: 'valueless', line: valueless.line, entry: valueless } as const),
    boolDiff === undefined
      ? undefined
      : ({ kind: 'boolean', line: boolDiff.line, entry: boolDiff } as const),
    diffBinary === undefined
      ? undefined
      : ({ kind: 'boolean', line: diffBinary.line, entry: diffBinary } as const),
  ].reduce<EagerCandidate | undefined>(pickLowerLine, undefined);
};

/** git's sequencer reads `commit.cleanup` as a string: with no value it dies. */
const cleanupValue: RefusalFinder = async (ctx) => {
  const entry = await findFirstValuelessEntry(ctx, 'commit', undefined, ['cleanup']);
  return entry === undefined ? undefined : { kind: 'valueless', line: entry.line, entry };
};

const algorithm = adapt(findFirstInvalidDiffAlgorithm);
const ignoreSubmodules = adapt(findFirstInvalidIgnoreSubmodules);
/** `diff.ignoreSubmodules` alone, for a builtin whose own callback parses it (`git_checkout_config`). */
export const ignoreSubmodulesRefusal: RefusalFinder = ignoreSubmodules;
const renameLimit = adapt(findFirstInvalidRenameLimit);
const renames = adapt(findFirstInvalidRenames);
const statusRenames = adapt(findFirstStatusRenameRefusal);
const suppressBlankEmpty = adapt(findFirstInvalidSuppressBlankEmpty);
const indentHeuristic = adapt(findFirstInvalidIndentHeuristic);

const BASIC: ReadonlyArray<RefusalFinder> = [
  userdiff,
  renameLimit,
  suppressBlankEmpty,
  indentHeuristic,
];

const CLASS_FINDERS: Readonly<Record<DiffConfigClass, ReadonlyArray<RefusalFinder>>> = {
  none: [],
  userdiff: [userdiff],
  blame: [userdiff, algorithm, indentHeuristic],
  basic: BASIC,
  sequencer: [...BASIC, cleanupValue],
  ui: [...BASIC, renames, algorithm, ignoreSubmodules],
  status: [
    userdiff,
    algorithm,
    ignoreSubmodules,
    statusRenames,
    suppressBlankEmpty,
    indentHeuristic,
  ],
};

export const assertOperationalRepositoryWithDiffConfig = (
  ctx: Context,
  gate: DiffConfigGate,
): Promise<FilePath> => {
  const { diff, ...rest } = gate;
  const finderGate: FinderGate = { ...rest, finders: CLASS_FINDERS[diff] };
  return assertOperationalRepositoryWithFinders(ctx, finderGate);
};

/** A second diff pass after the gate: the class finders alone, no race against the eager config. */
export const assertDiffConfigValid = async (
  ctx: Context,
  cls: Exclude<DiffConfigClass, 'none'>,
): Promise<void> => {
  const hit = await firstRefusal(ctx, CLASS_FINDERS[cls]);
  if (hit !== undefined) throwEagerCandidate(hit);
};
