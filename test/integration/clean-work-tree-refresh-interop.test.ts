/**
 * Cross-tool interop — the clean-tree check that starts a rebase writes back the stat data
 * it refreshed, before it refuses or goes on, so a later reset step leaves an unchanged
 * file with git's bytes whatever converts it on the new base.
 *
 * @proves
 *   surface:        rebase, pull
 *   bucket:         cross-tool-interop
 *   unique:         a rebase writes back the index stat data its clean-tree check refreshed, before it refuses or goes on, as git does
 *   interopSurface: rebase
 */
import { existsSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GIT_AVAILABLE, git, makePeerPair, type PeerPair } from './interop-helpers.js';
import { POSIX } from './merge-twin-fixtures.js';
import {
  type Consumer,
  PULL_REBASE_MERGES,
  PULLS,
  REBASE_INTERACTIVE,
  REPLAYS,
  type RenameRow,
  runBoth,
  stateFor,
  whoFor,
} from './rename-twin-fixtures.js';
import type { CommitSpec, Files } from './virtual-base-fixtures.js';

const ATTRIBUTES = '.gitattributes';
const LATER = 1_893_452_400;
const SETTLED_AGE_MS = 60_000;
const TOUCHED = ['keep', 'z/keep'] as const;
const KEEP_IDENT = 'keep $Id$\n';

const listed = (commands: ReadonlyArray<Consumer>, command: string): Consumer => {
  const found = commands.find((consumer) => consumer.command === command);
  if (found === undefined) throw new Error(`no consumer runs ${command}`);
  return found;
};

const AT_A_PICK = listed(REPLAYS, 'rebase -r, at a pick');
const AT_A_MERGE = listed(REPLAYS, 'rebase -r, at a merge');

const CONSUMERS: ReadonlyArray<Consumer> = [
  listed(REPLAYS, 'rebase'),
  AT_A_PICK,
  AT_A_MERGE,
  listed(PULLS, 'pull --rebase'),
  REBASE_INTERACTIVE,
  PULL_REBASE_MERGES,
];

interface Conversion {
  readonly label: string;
  /** The rule the upstream alone brings; absent when the configuration converts. */
  readonly rule?: string;
  readonly keep?: string;
  readonly config: ReadonlyArray<readonly [string, string]>;
  readonly posixOnly: boolean;
}

const EOL: Conversion = { label: 'eol', rule: '* text eol=crlf\n', config: [], posixOnly: false };
const AUTOCRLF: Conversion = { label: 'autocrlf', config: [], posixOnly: false };
const IDENT: Conversion = {
  label: 'ident',
  rule: '* ident\n',
  keep: KEEP_IDENT,
  config: [],
  posixOnly: false,
};
const FILTER: Conversion = {
  label: 'filter',
  rule: '* filter=x\n',
  config: [
    ['filter.x.smudge', 'tr a-z A-Z'],
    ['filter.x.clean', 'tr A-Z a-z'],
  ],
  posixOnly: true,
};

const CONVERSIONS: ReadonlyArray<Conversion> = [EOL, AUTOCRLF, IDENT, FILTER].filter(
  (conversion) => POSIX || !conversion.posixOnly,
);

const recreates = (consumer: Consumer): boolean => consumer === AT_A_MERGE;

const withKeep = (conversion: Conversion): Files =>
  conversion.keep === undefined ? {} : { keep: conversion.keep };

const withRule = (conversion: Conversion): Files =>
  conversion.rule === undefined ? {} : { [ATTRIBUTES]: conversion.rule };

/** The upstream alone brings the conversion; the branch adds `s`. */
const rowFor = (consumer: Consumer, conversion: Conversion): RenameRow => {
  const keep = withKeep(conversion);
  const shared = { exitCode: 1 as const, stages: {}, config: conversion.config };
  const who = whoFor(consumer);
  if (recreates(consumer)) {
    return {
      ...shared,
      title: conversion.label,
      who,
      base: { ...withRule(conversion), ...keep },
      ours: keep,
      theirs: { s: 's\n', ...keep },
    };
  }
  return {
    ...shared,
    title: conversion.label,
    who,
    base: { a: 'a\n', ...keep },
    ours: { a: 'a\n', ...withRule(conversion), ...keep },
    theirs: { a: 'a\n', s: 's\n', ...keep },
  };
};

/** The recreated history's `topic` holds the conversion's `keep` too. */
const withKeepOnTopic =
  (conversion: Conversion) =>
  (consumer: Consumer): Consumer => ({
    ...consumer,
    build: (row) => {
      const spec = consumer.build(row);
      const topic = (commit: CommitSpec): CommitSpec =>
        commit.name !== 'topic' || 'sameTreeAs' in commit.files
          ? commit
          : { ...commit, files: { ...commit.files, ...withKeep(conversion) } };
      return { ...spec, commits: spec.commits.map(topic) };
    },
  });

const consumerFor = (consumer: Consumer, conversion: Conversion): Consumer =>
  recreates(consumer) ? withKeepOnTopic(conversion)(consumer) : consumer;

/** Ages every tracked file so none stays racily clean, then refreshes the index. */
const settle = (dir: string): void => {
  const settled = new Date(Date.now() - SETTLED_AGE_MS);
  for (const tracked of git(dir, 'ls-files').split('\n').filter(Boolean)) {
    utimesSync(path.join(dir, tracked), settled, settled);
  }
  git(dir, 'update-index', '-q', '--refresh');
};

const touch = (dir: string): void => {
  for (const name of TOUCHED) utimesSync(path.join(dir, name), LATER, LATER);
};

const KEPT = new Map<string, Buffer>();

const record = (dir: string): void => {
  KEPT.set(dir, readFileSync(path.join(dir, 'keep')));
};

const editedFor = (consumer: Consumer): string => (recreates(consumer) ? 'resolved' : 'a');

const edit = (dir: string, name: string): void => {
  writeFileSync(path.join(dir, name), 'edited\n');
};

const configure = (conversion: Conversion) => (dir: string) => {
  if (conversion === AUTOCRLF) git(dir, 'config', 'core.autocrlf', 'true');
};

interface Scenario {
  readonly title: readonly [string, string, string];
  readonly consumer: Consumer;
  readonly row: RenameRow;
  readonly prepare: (dir: string) => void;
  readonly verdict: readonly [number, string | object];
  readonly edited?: string;
  readonly locked: boolean;
}

const refusal = (consumer: Consumer, edited: string): Scenario['verdict'] => [
  consumer.command.startsWith('pull') ? 128 : 1,
  { code: 'WORKING_TREE_DIRTY', localChanges: [edited], untracked: [] },
];

const startedBy =
  (conversion: Conversion, ...steps: ReadonlyArray<(dir: string) => void>) =>
  (dir: string): void => {
    settle(dir);
    configure(conversion)(dir);
    for (const step of steps) step(dir);
  };

/** The filter smudges the upstream's rule, so a later pick over the topic's tree meets it as an edit; git stops there too. */
const verdictOf = (consumer: Consumer, conversion: Conversion): Scenario['verdict'] =>
  recreates(consumer) && conversion === FILTER ? refusal(consumer, ATTRIBUTES) : [0, 'rebased'];

const KEEP_THE_BYTES: ReadonlyArray<Scenario> = CONSUMERS.flatMap((consumer) =>
  CONVERSIONS.map((conversion) => ({
    title: [consumer.command, 'the bytes of keep', conversion.label] as const,
    consumer: consumerFor(consumer, conversion),
    row: rowFor(consumer, conversion),
    prepare: startedBy(conversion, touch, record),
    verdict: verdictOf(consumer, conversion),
    locked: false,
  })),
);

const WRITE_BACK: ReadonlyArray<Scenario> = CONSUMERS.map((consumer) => {
  const edited = editedFor(consumer);
  return {
    title: [consumer.command, 'the edit of a tracked file', EOL.label] as const,
    consumer: consumerFor(consumer, EOL),
    row: rowFor(consumer, EOL),
    prepare: startedBy(EOL, touch, (dir) => edit(dir, edited)),
    verdict: refusal(consumer, edited),
    edited,
    locked: false,
  };
});

const HELD_LOCK: ReadonlyArray<Scenario> = [
  {
    title: [AT_A_PICK.command, 'index.lock held', EOL.label],
    consumer: AT_A_PICK,
    row: rowFor(AT_A_PICK, EOL),
    prepare: startedBy(
      EOL,
      touch,
      (dir) => edit(dir, 'a'),
      (dir) => writeFileSync(path.join(dir, '.git', 'index.lock'), ''),
    ),
    verdict: refusal(AT_A_PICK, 'a'),
    edited: 'a',
    locked: true,
  },
];

const withAutostash = (consumer: Consumer, args: ReadonlyArray<string>, run: Consumer['run']) => ({
  ...consumer,
  command: `${consumer.command}, with autostash`,
  git: args,
  run,
});

const REBASE_AUTOSTASH: Consumer = withAutostash(
  AT_A_PICK,
  ['rebase', '-r', '--autostash', 'main'],
  (repo) => repo.rebase.run({ upstream: 'main', rebaseMerges: true, autostash: true }),
);

const PULL_AUTOSTASH: Consumer = withAutostash(
  PULL_REBASE_MERGES,
  [...PULL_REBASE_MERGES.git, '--autostash'],
  (repo) =>
    repo.pull({ rebase: 'merges', autostash: true }).then((result) => {
      if (result.integration !== 'rebase') throw new Error('pull did not rebase');
      return result.rebase;
    }),
);

const CONTROLS: ReadonlyArray<Scenario> = [REBASE_AUTOSTASH, PULL_AUTOSTASH].map((consumer) => ({
  title: [consumer.command, 'an edited a', EOL.label] as const,
  consumer,
  row: rowFor(consumer, EOL),
  prepare: startedBy(EOL, touch, (dir) => edit(dir, 'a'), record),
  verdict: [0, 'rebased'] as const,
  locked: false,
}));

const WHOLE_KEEP: ReadonlyArray<Scenario> = [...KEEP_THE_BYTES, ...CONTROLS];

const diffFiles = (dir: string): ReadonlyArray<string> =>
  git(dir, 'diff-files', '--name-only').split('\n').filter(Boolean);

describe.skipIf(!GIT_AVAILABLE)(
  'a rebase writes back the stat data its clean-tree check refreshed interop',
  { timeout: 60_000 },
  () => {
    const pairs: PeerPair[] = [];

    afterEach(async () => {
      await Promise.all(pairs.splice(0).map((pair) => pair.dispose()));
      KEPT.clear();
    });

    const run = async ({ consumer, row, prepare }: Scenario) => {
      const pair = await makePeerPair('clean-work-tree-refresh');
      pairs.push(pair);
      return { ...pair, ...(await runBoth(pair, consumer, row, prepare)) };
    };

    describe.each(WHOLE_KEEP.map((scenario) => [...scenario.title, scenario] as const))(
      'Given %s, with %s, converting by %s',
      (_command, _subject, _conversion, scenario) => {
        describe('When both tools run the command', () => {
          it("Then the state matches git's and keep holds the bytes it held", async () => {
            // Arrange
            const sut = run;

            // Act
            const result = await sut(scenario);

            // Assert
            expect([result.exitCode, result.outcome]).toMatchObject([...scenario.verdict]);
            const state = stateFor(scenario.consumer);
            expect(state(result.ours)).toEqual(state(result.peer));
            expect(readFileSync(path.join(result.ours, 'keep'))).toEqual(KEPT.get(result.ours));
          });
        });
      },
    );

    describe.each(
      [...WRITE_BACK, ...HELD_LOCK].map((scenario) => [...scenario.title, scenario] as const),
    )('Given %s, with %s, converting by %s', (_command, _subject, _conversion, scenario) => {
      describe('When both tools refuse the command', () => {
        it("Then the refusal names the edit and the index holds what git's does", async () => {
          // Arrange
          const sut = run;

          // Act
          const result = await sut(scenario);

          // Assert
          expect([result.exitCode, result.outcome]).toMatchObject([...scenario.verdict]);
          expect(diffFiles(result.ours)).toEqual(diffFiles(result.peer));
          if (scenario.locked) {
            expect(diffFiles(result.ours)).toContain('keep');
            expect(existsSync(path.join(result.ours, '.git', 'index.lock'))).toBe(true);
            expect(existsSync(path.join(result.peer, '.git', 'index.lock'))).toBe(true);
            return;
          }
          expect(diffFiles(result.ours)).toEqual([scenario.edited]);
        });
      });
    });
  },
);
