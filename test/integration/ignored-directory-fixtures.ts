/**
 * The matrix a conflict stop over an ignored-only directory is checked against: twelve shapes of a
 * write at a path a directory holds, the occupants that directory can hold, and what git does for
 * each command. The interop files only choose which commands they run.
 */
import {
  bothWays,
  CONSUMERS,
  type Consumer,
  ignoredInside,
  lines,
  link,
  type Occupant,
  occupantsAt,
  type RenameCase,
  type RenameRow,
  whoFor,
} from './rename-twin-fixtures.js';
import type { Files } from './virtual-base-fixtures.js';

const ORIGINAL = lines();
const EDITED_FIRST = lines({ 1: 'edited 1' });
const EDITED_LAST = lines({ 8: 'edited 8' });

type ShapeKey =
  | 'two-paths'
  | 'clean-beside'
  | 'symlink-delete'
  | 'beside-change'
  | 'rename-delete'
  | 'ident'
  | 'crlf'
  | 'autocrlf'
  | 'modify-delete'
  | 'other-path'
  | 'add-delete'
  | 'moved-aside';

export interface Shape {
  readonly key: ShapeKey;
  readonly given: RenameCase;
  readonly occupants: ReadonlyArray<Occupant>;
}

const AT = occupantsAt('q');
const labelled = (...labels: ReadonlyArray<string>): ReadonlyArray<Occupant> =>
  AT.filter(({ label }) => labels.includes(label));
const NOTHING_IGNORED_UNTRACKED = labelled('nothing', 'an ignored file', 'an untracked file');
const IGNORED_ONLY = labelled('an ignored file');

const conflicting = (
  title: string,
  base: Files,
  renaming: Files,
  other: Files,
  extra: Partial<RenameCase> = {},
): RenameCase => ({ title, base, renaming, other, exitCode: 1, stages: {}, ...extra });

const renamedAway = (title: string, extra: Partial<RenameCase> = {}): RenameCase =>
  conflicting(title, { 'q/f': ORIGINAL }, {}, { q: EDITED_LAST }, extra);

const withAttributes = (text: string, title: string): RenameCase => {
  const given = renamedAway(title);
  const attributes = { '.gitattributes': text };
  return {
    ...given,
    base: { ...given.base, ...attributes },
    renaming: { ...given.renaming, ...attributes },
    other: { ...given.other, ...attributes },
  };
};

const TWO_PATHS = conflicting(
  'a rename/rename to two paths',
  { 'q/f': ORIGINAL },
  { w: EDITED_FIRST },
  { q: EDITED_LAST },
);

const movedAsideOccupants: ReadonlyArray<Occupant> = [
  AT[0] as Occupant,
  {
    label: 'an ignored file in n~side',
    change: ignoredInside('n~side'),
    untracked: false,
    ignored: 'n~side/secret',
  },
  {
    label: 'an ignored file in n~HEAD',
    change: ignoredInside('n~HEAD'),
    untracked: false,
    ignored: 'n~HEAD/secret',
  },
];

export const SHAPES: ReadonlyArray<Shape> = [
  { key: 'two-paths', given: TWO_PATHS, occupants: AT },
  {
    key: 'clean-beside',
    given: conflicting(
      'a clean line merge beside a conflict',
      { 'q/f': ORIGINAL, c: 'c\n' },
      { 'q/f': EDITED_FIRST, c: 'ours\n' },
      { q: EDITED_LAST, c: 'theirs\n' },
    ),
    occupants: AT.filter(({ label }) => label !== 'an empty directory'),
  },
  {
    key: 'symlink-delete',
    given: conflicting(
      'a symlink rename/delete',
      { 'q/f': link('target') },
      {},
      { q: link('target') },
    ),
    occupants: AT,
  },
  {
    key: 'beside-change',
    given: {
      ...TWO_PATHS,
      title: 'a rename/rename beside a clean change',
      other: { ...TWO_PATHS.other, keep: 'keep edited\n', zz: 'zz\n' },
    },
    occupants: NOTHING_IGNORED_UNTRACKED,
  },
  {
    key: 'rename-delete',
    given: renamedAway('a rename/delete'),
    occupants: NOTHING_IGNORED_UNTRACKED,
  },
  {
    key: 'ident',
    given: withAttributes('* ident\n', 'a rename/delete under ident'),
    occupants: IGNORED_ONLY,
  },
  {
    key: 'crlf',
    given: withAttributes('* text eol=crlf\n', 'a rename/delete under eol=crlf'),
    occupants: IGNORED_ONLY,
  },
  {
    key: 'autocrlf',
    given: renamedAway('a rename/delete under core.autocrlf', {
      config: [['core.autocrlf', 'true']],
    }),
    occupants: NOTHING_IGNORED_UNTRACKED,
  },
  {
    key: 'modify-delete',
    given: conflicting('a modify/delete', { q: ORIGINAL }, {}, { q: EDITED_LAST }),
    occupants: NOTHING_IGNORED_UNTRACKED,
  },
  {
    key: 'other-path',
    given: conflicting('a rename/delete of another path', { a: ORIGINAL }, {}, { q: EDITED_LAST }),
    occupants: NOTHING_IGNORED_UNTRACKED,
  },
  {
    key: 'add-delete',
    given: conflicting(
      'a rename against a delete and an add',
      { 'q/f': ORIGINAL },
      { w: EDITED_FIRST },
      { q: 'x\n' },
    ),
    occupants: NOTHING_IGNORED_UNTRACKED,
  },
  {
    key: 'moved-aside',
    given: conflicting(
      'a file moved aside beside a new directory',
      { a: ORIGINAL },
      { a: EDITED_FIRST, 'n/x': 'x\n' },
      { n: EDITED_LAST },
    ),
    occupants: movedAsideOccupants,
  },
];

export interface Cell {
  readonly consumer: Consumer;
  readonly shape: Shape;
  readonly occupant: Occupant;
  readonly row: RenameRow;
}

const rowOf = (consumer: Consumer, given: RenameCase): ReadonlyArray<RenameRow> =>
  bothWays([given]).filter(({ who }) => who === whoFor(consumer));

const consumerOf = (command: string): Consumer => {
  const found = CONSUMERS.find((consumer) => consumer.command === command);
  if (found === undefined) throw new Error(`no consumer runs ${command}`);
  return found;
};

/** Every shape under every occupant for these commands; off POSIX the link shapes drop out. */
export const cellsFor = (commands: ReadonlyArray<string>): ReadonlyArray<Cell> =>
  commands
    .map(consumerOf)
    .flatMap((consumer) =>
      SHAPES.flatMap((shape) =>
        rowOf(consumer, shape.given).flatMap((row) =>
          shape.occupants.map((occupant) => ({ consumer, shape, occupant, row })),
        ),
      ),
    );

export const titleOf = ({
  consumer,
  shape,
  occupant,
  row,
}: Cell): readonly [string, string, string, string] =>
  [consumer.command, shape.given.title, occupant.label, row.who] as const;

const DIRTY = { code: 'WORKING_TREE_DIRTY', localChanges: [], untracked: ['q'] } as const;
const WOULD_OVERWRITE = {
  code: 'STASH_APPLY_WOULD_OVERWRITE',
  paths: ['q'],
  localChanges: [],
  untracked: ['q'],
} as const;

const STASHES = ['stash apply', 'stash pop'];
const REBASES = ['rebase', 'rebase -r, at a pick', 'rebase -r, at a merge', 'pull --rebase'];
const REBASES_AFTER_CHECKOUT = ['rebase', 'rebase -r, at a pick', 'pull --rebase'];

/** The inner merge of a virtual base leaves no write at the path for these shapes. */
const NO_INNER_WRITE: ReadonlyArray<ShapeKey> = ['clean-beside', 'symlink-delete', 'add-delete'];

const overVirtualBase = ({ consumer }: Cell): boolean =>
  consumer.command === 'merge, over a virtual base';

const refuses = (cell: Cell): boolean =>
  cell.occupant.untracked && !(overVirtualBase(cell) && NO_INNER_WRITE.includes(cell.shape.key));

const refusalOf = ({ consumer }: Cell): readonly [number, object] => {
  if (STASHES.includes(consumer.command)) return [128, WOULD_OVERWRITE];
  if (REBASES.includes(consumer.command)) return [1, DIRTY];
  if (['cherry-pick', 'revert'].includes(consumer.command)) return [128, DIRTY];
  return [2, DIRTY];
};

/** git's exit code and tsgit's result kind, or tsgit's refusal data. */
export const verdictOf = (cell: Cell): readonly [number, string | object] => {
  if (refuses(cell)) return refusalOf(cell);
  if (overVirtualBase(cell) && cell.shape.key === 'symlink-delete') return [0, 'merge'];
  return [1, 'conflict'];
};

/** Whether the ignored file is still there after the command. */
export const ignoredKept = (cell: Cell): boolean => {
  const { consumer, shape, occupant } = cell;
  if (refuses(cell)) return true;
  if (shape.key === 'moved-aside') {
    return occupant.label.endsWith('n~side')
      ? consumer.command !== 'merge'
      : !REBASES_AFTER_CHECKOUT.includes(consumer.command);
  }
  return overVirtualBase(cell) && NO_INNER_WRITE.includes(shape.key);
};
