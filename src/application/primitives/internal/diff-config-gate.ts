import type { FilePath } from '../../../domain/objects/object-id.js';
import type { Context } from '../../../ports/context.js';
import {
  type DiffKeyRefusal,
  findFirstInvalidDiffAlgorithm,
  findFirstInvalidIgnoreSubmodules,
  findFirstInvalidRenameLimit,
  findFirstInvalidRenames,
  findFirstStatusRenameRefusal,
} from '../config-read.js';
import {
  assertOperationalRepositoryWithFinders,
  diffDriverCandidates,
  type EagerCandidate,
  type FinderGate,
  firstRefusal,
  pickLowerLine,
  type RefusalFinder,
  throwEagerCandidate,
} from './repo-state.js';

export type DiffConfigClass = 'none' | 'userdiff' | 'blame' | 'basic' | 'ui' | 'status';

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

const toCandidate = (refusal: DiffKeyRefusal | undefined): EagerCandidate | undefined =>
  refusal === undefined ? undefined : { ...refusal, line: refusal.entry.line };

const adapt =
  (find: (ctx: Context) => Promise<DiffKeyRefusal | undefined>): RefusalFinder =>
  async (ctx) =>
    toCandidate(await find(ctx));

const userdiff: RefusalFinder = async (ctx) =>
  (await diffDriverCandidates(ctx, USERDIFF_STRING_KEYS)).reduce<EagerCandidate | undefined>(
    pickLowerLine,
    undefined,
  );

const algorithm = adapt(findFirstInvalidDiffAlgorithm);
const ignoreSubmodules = adapt(findFirstInvalidIgnoreSubmodules);
const renameLimit = adapt(findFirstInvalidRenameLimit);
const renames = adapt(findFirstInvalidRenames);
const statusRenames = adapt(findFirstStatusRenameRefusal);

const BASIC: ReadonlyArray<RefusalFinder> = [userdiff, renameLimit];

const CLASS_FINDERS: Readonly<Record<DiffConfigClass, ReadonlyArray<RefusalFinder>>> = {
  none: [],
  userdiff: [userdiff],
  blame: [userdiff, algorithm],
  basic: BASIC,
  ui: [...BASIC, renames, algorithm, ignoreSubmodules],
  status: [userdiff, algorithm, ignoreSubmodules, statusRenames],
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
