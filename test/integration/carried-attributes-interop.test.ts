/**
 * Cross-tool interop — a two-way write converts each file with the .gitattributes the
 * result index holds, also when HEAD and the target agree on it and the work-tree copy
 * was edited, deleted or rewritten by its own smudge filter.
 *
 * @proves
 *   surface:        checkout, merge, pull, cherryPick, revert, stash, rebase
 *   bucket:         cross-tool-interop
 *   unique:         a two-way write reads a .gitattributes HEAD and the target agree on from the result index, as git does
 *   interopSurface: checkout
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GIT_AVAILABLE, git, makePeerPair, type PeerPair } from './interop-helpers.js';
import { POSIX } from './merge-twin-fixtures.js';
import {
  CONSUMERS,
  type Consumer,
  MERGE,
  OVER_A_VIRTUAL_BASE,
  PULL_REBASE_MERGES,
  REBASE_INTERACTIVE,
  type RenameRow,
  runBoth,
  stateFor,
  whoFor,
} from './rename-twin-fixtures.js';
import type { CommitSpec, Files } from './virtual-base-fixtures.js';

const ATTRIBUTES = '.gitattributes';
const NO_RULE = '# none\n';
const SOURCE = 's $Id$\n';
const SOURCE_ID = createHash('sha1').update(`blob ${SOURCE.length}\0${SOURCE}`).digest('hex');
const REBASED_AT_A_MERGE = 'rebase -r, at a merge';

const CHECKOUT: Consumer = {
  command: 'checkout',
  build: MERGE.build,
  checkout: 'main',
  git: ['checkout', 'side'],
  run: (repo) => repo.checkout({ rev: 'side' }).then(() => ({ kind: 'checked out' })),
};

/** The merge consumer's history, with `topic` also carrying the base's attributes. */
const withAttributesOnTopic = (consumer: Consumer): Consumer => ({
  ...consumer,
  build: (row) => {
    const spec = consumer.build(row);
    const carried = row.base[ATTRIBUTES];
    const topic = (commit: CommitSpec): CommitSpec =>
      commit.name !== 'topic' || carried === undefined || 'sameTreeAs' in commit.files
        ? commit
        : { ...commit, files: { ...commit.files, [ATTRIBUTES]: carried } };
    return { ...spec, commits: spec.commits.map(topic) };
  },
});

/**
 * The two bases carry the base's files and the tips carry the sides', so the outer merge
 * has something to write over the virtual base.
 */
const withSidesAtTheTips = (consumer: Consumer): Consumer => ({
  ...consumer,
  build: (row) => {
    const spec = consumer.build(row);
    const trees: Readonly<Record<string, Files | undefined>> = {
      one: row.base,
      two: row.base,
      main: row.ours,
      side: row.theirs,
    };
    const placed = (commit: CommitSpec): CommitSpec => {
      const files = trees[commit.name];
      return files === undefined ? commit : { ...commit, files };
    };
    return { ...spec, commits: spec.commits.map(placed) };
  },
});

const REWORKED: Readonly<Record<string, (consumer: Consumer) => Consumer>> = {
  [REBASED_AT_A_MERGE]: withAttributesOnTopic,
  [OVER_A_VIRTUAL_BASE.command]: withSidesAtTheTips,
};

const CONSUMER_LIST: ReadonlyArray<Consumer> = [
  ...CONSUMERS.map((consumer) => (REWORKED[consumer.command] ?? ((same) => same))(consumer)),
  CHECKOUT,
  REBASE_INTERACTIVE,
  PULL_REBASE_MERGES,
];

interface Conversion {
  readonly label: string;
  readonly rule: string;
  readonly config: ReadonlyArray<readonly [string, string]>;
  readonly converted: string;
  readonly posixOnly: boolean;
}

const CONVERSIONS: ReadonlyArray<Conversion> = [
  {
    label: 'filter',
    rule: '* filter=x\n',
    config: [
      ['filter.x.smudge', 'tr a-z A-Z'],
      ['filter.x.clean', 'tr A-Z a-z'],
    ],
    converted: 'S $ID$\n',
    posixOnly: true,
  },
  {
    label: 'eol',
    rule: '* text eol=crlf\n',
    config: [],
    converted: 's $Id$\r\n',
    posixOnly: false,
  },
  {
    label: 'ident',
    rule: '* ident\n',
    config: [],
    converted: `s $Id: ${SOURCE_ID} $\n`,
    posixOnly: false,
  },
];

type ModeLabel = 'drops' | 'adds' | 'deleted' | 'self-smudged' | 'incoming';

type Change = (dir: string) => void;
type Histories = Pick<RenameRow, 'base' | 'ours' | 'theirs'>;

const SETTLED_AGE_MS = 60_000;

/** Ages every tracked file so none stays racily clean: git refuses a rebase over one it cannot tell apart. */
const refresh = (dir: string): void => {
  const settled = new Date(Date.now() - SETTLED_AGE_MS);
  for (const tracked of git(dir, 'ls-files').split('\n').filter(Boolean)) {
    utimesSync(path.join(dir, tracked), settled, settled);
  }
  git(dir, 'update-index', '-q', '--refresh');
};

const workCopy = (dir: string): string => path.join(dir, ATTRIBUTES);

const assertWorkCopyDiffers = (dir: string): void => {
  const indexCopy = git(dir, 'show', `:${ATTRIBUTES}`);
  const present = existsSync(workCopy(dir));
  expect(present ? readFileSync(workCopy(dir), 'utf8') : undefined).not.toBe(indexCopy);
};

const rewrite =
  (text: (rule: string) => string) =>
  (rule: string) =>
  (dir: string): void => {
    refresh(dir);
    writeFileSync(workCopy(dir), text(rule));
    assertWorkCopyDiffers(dir);
  };

const kept = (rule: string): Files => ({ [ATTRIBUTES]: rule });
const incomingSource = (rule: string): Files => ({ [ATTRIBUTES]: rule, s: SOURCE });

const dropsFiles = (rule: string): Histories => ({
  base: kept(rule),
  ours: kept(rule),
  theirs: incomingSource(rule),
});

const CHANGES = {
  drops: rewrite(() => NO_RULE),
  adds: rewrite((rule) => rule),
  deleted: (_rule: string) => (dir: string) => {
    refresh(dir);
    rmSync(workCopy(dir));
    assertWorkCopyDiffers(dir);
  },
  smudged: (_rule: string) => (dir: string) => {
    refresh(dir);
    assertWorkCopyDiffers(dir);
  },
  nothing: (_rule: string) => (dir: string) => refresh(dir),
};

const modeFor = (
  label: ModeLabel,
  conversion: Conversion,
  consumer: Consumer,
): Histories & { change: Change; governs: boolean } => {
  const { rule } = conversion;
  const sideCheckout = consumer.checkout === 'side';
  if (label === 'adds') {
    return {
      base: kept(NO_RULE),
      ours: kept(NO_RULE),
      theirs: incomingSource(NO_RULE),
      change: CHANGES.adds(rule),
      governs: false,
    };
  }
  if (label === 'incoming') {
    return {
      base: kept(NO_RULE),
      ours: kept(NO_RULE),
      theirs: incomingSource(rule),
      change: CHANGES.nothing(rule),
      governs: true,
    };
  }
  if (label === 'self-smudged') {
    const files = sideCheckout
      ? { base: {}, ours: kept(rule), theirs: { s: SOURCE } }
      : dropsFiles(rule);
    return {
      ...files,
      change: sideCheckout ? CHANGES.nothing(rule) : CHANGES.smudged(rule),
      governs: true,
    };
  }
  return { ...dropsFiles(rule), change: CHANGES[label](rule), governs: true };
};

const LABELS: ReadonlyArray<ModeLabel> = ['drops', 'adds', 'deleted', 'self-smudged', 'incoming'];
const REFUSING: ReadonlyArray<ModeLabel> = ['drops', 'adds', 'deleted'];

const rebases = (consumer: Consumer): boolean =>
  consumer.checkout === 'side' || consumer.command === REBASED_AT_A_MERGE;

const KINDS: Readonly<Record<string, string>> = {
  merge: 'merge',
  'merge, over a virtual base': 'merge',
  pull: 'merge',
  'cherry-pick': 'picked',
  revert: 'reverted',
  'stash apply': 'applied',
  'stash pop': 'applied',
  checkout: 'checked out',
};

interface Cell {
  readonly consumer: Consumer;
  readonly conversion: Conversion;
  readonly label: ModeLabel;
  readonly row: RenameRow;
  readonly change: (dir: string) => void;
  /** What `s` holds when the command writes it. */
  readonly expectedSource: string;
  readonly conflicting: boolean;
}

const cellOf = (
  consumer: Consumer,
  conversion: Conversion,
  label: ModeLabel,
  conflicting: boolean,
): Cell => {
  const mode = modeFor(label, conversion, consumer);
  const withConflict = (files: Files, text: string): Files =>
    conflicting ? { ...files, c: text } : files;
  const row: RenameRow = {
    title: `${label} with ${conversion.label}`,
    base: withConflict(mode.base, 'C\n'),
    ours: withConflict(mode.ours, 'OURS\n'),
    theirs: withConflict(mode.theirs, 'THEIRS\n'),
    exitCode: conflicting ? 1 : 0,
    stages: {},
    config: conversion.config,
    who: whoFor(consumer),
  };
  const expectedSource = mode.governs ? conversion.converted : SOURCE;
  return { consumer, conversion, label, row, change: mode.change, expectedSource, conflicting };
};

const available = (conversion: Conversion): boolean => POSIX || !conversion.posixOnly;

const CELLS: ReadonlyArray<Cell> = CONSUMER_LIST.flatMap((consumer) =>
  CONVERSIONS.filter(available).flatMap((conversion) =>
    LABELS.filter((label) => label !== 'self-smudged' || conversion.label === 'filter').map(
      (label) => cellOf(consumer, conversion, label, false),
    ),
  ),
);

const CONFLICTING: ReadonlyArray<Cell> = CONSUMER_LIST.filter(
  ({ command }) => command === 'merge' || command === 'cherry-pick',
).flatMap((consumer) =>
  CONVERSIONS.filter(available).map((conversion) => cellOf(consumer, conversion, 'drops', true)),
);

/** A smudged filter rule in the work tree stops applying, so git sees every file as edited. */
const startsSmudged = ({ consumer, conversion, label }: Cell): boolean =>
  conversion.label === 'filter' &&
  ((consumer.checkout === 'side' && label === 'incoming') ||
    (consumer.command === REBASED_AT_A_MERGE && label === 'self-smudged'));

const refuses = (cell: Cell): boolean =>
  rebases(cell.consumer) &&
  !cell.conflicting &&
  (REFUSING.includes(cell.label) || startsSmudged(cell));

const refusalCode = (consumer: Consumer): number => (consumer.command.startsWith('pull') ? 128 : 1);

const titleOf = (cell: Cell): readonly [string, string, string] => [
  cell.consumer.command,
  cell.label,
  cell.conversion.label,
];

const verdictOf = (cell: Cell): readonly [number, string | object] => {
  if (cell.conflicting) return [1, 'conflict'];
  if (refuses(cell)) {
    return [
      refusalCode(cell.consumer),
      {
        code: 'WORKING_TREE_DIRTY',
        untracked: [],
        localChanges: expect.arrayContaining([ATTRIBUTES]),
      },
    ];
  }
  return [0, rebases(cell.consumer) ? 'rebased' : (KINDS[cell.consumer.command] ?? 'unknown')];
};

/** A pull's merge commit names its remote as each tool reaches it, so its tree stands for it. */
const stateAfter = (consumer: Consumer, dir: string) => {
  const state = stateFor(consumer)(dir);
  return consumer.command === 'pull'
    ? { ...state, head: git(dir, 'rev-parse', 'HEAD^{tree}') }
    : state;
};

describe.skipIf(!GIT_AVAILABLE)(
  'a carried .gitattributes read from the result index interop',
  { timeout: 60_000 },
  () => {
    const pairs: PeerPair[] = [];

    afterEach(async () => {
      await Promise.all(pairs.splice(0).map((pair) => pair.dispose()));
    });

    const run = async (cell: Cell) => {
      const pair = await makePeerPair('carried-attributes');
      pairs.push(pair);
      return { ...pair, ...(await runBoth(pair, cell.consumer, cell.row, cell.change)) };
    };

    describe.each([...CELLS, ...CONFLICTING].map((cell) => [...titleOf(cell), cell] as const))(
      'Given %s, with the work-tree .gitattributes %s, converting by %s',
      (_command, _mode, _conversion, cell) => {
        describe('When both tools run the command', () => {
          it('Then the verdict and the state match git’s, and s holds the bytes the index rules give', async () => {
            // Arrange
            const sut = run;

            // Act
            const result = await sut(cell);

            // Assert
            expect([result.exitCode, result.outcome]).toMatchObject([...verdictOf(cell)]);
            expect(stateAfter(cell.consumer, result.ours)).toEqual(
              stateAfter(cell.consumer, result.peer),
            );
            if (!refuses(cell)) {
              expect(readFileSync(path.join(result.ours, 's'), 'latin1')).toBe(cell.expectedSource);
            }
          });
        });
      },
    );
  },
);
