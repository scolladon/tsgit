/**
 * Cross-tool interop — which of the outer merge's settings the inner merge of the merge bases keeps.
 * Both tools merge byte-identical criss-cross histories (O, then M on main and D on dev,
 * cross-merged by `-s ours`), so the index stages, the work tree and the new loose objects, which
 * reveal the virtual tree, compare byte for byte.
 *
 * @proves
 *   surface:        repo.merge.run
 *   bucket:         cross-tool-interop
 *   unique:         the rename, directory-rename, renormalize and subtree settings of the virtual base's inner merge
 *   interopSurface: merge
 */
import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GIT_AVAILABLE, git, lsStage, makePeerPair, type PeerPair } from './interop-helpers.js';
import { autoMergeOf, onDisk, stagesOf } from './merge-twin-fixtures.js';
import {
  buildHistory,
  EPOCH,
  type Files,
  type HistorySpec,
  headReflogSubject,
  looseObjects,
  type MergeAttempt,
  type MergeRuns,
  mergeBoth,
  newObjects,
} from './virtual-base-fixtures.js';

const pairs: PeerPair[] = [];

afterEach(async () => {
  await Promise.all(pairs.splice(0).map((pair) => pair.dispose()));
});

interface Ran {
  readonly pair: PeerPair;
  readonly runs: MergeRuns;
  readonly before: ReadonlySet<string>;
}

/** `O`, then `D` (the older base, branch 1) and `M` over it, cross-merged `-s ours`. */
const s3 = (o: Files, m: Files, d: Files, config: HistorySpec['config'] = []): HistorySpec => ({
  commits: [
    { name: 'O', parents: [], at: EPOCH + 1, files: { k: 'k\n', ...o } },
    { name: 'D', parents: ['O'], at: EPOCH + 2, files: { k: 'k\n', ...d } },
    { name: 'M', parents: ['O'], at: EPOCH + 3, files: { k: 'k\n', ...m } },
    { name: 'main', parents: ['M', 'D'], at: EPOCH + 4, files: { sameTreeAs: 'M' } },
    { name: 'dev', parents: ['D', 'M'], at: EPOCH + 4, files: { sameTreeAs: 'D' } },
  ],
  branches: { main: 'main', dev: 'dev' },
  config,
});

/** `dev` root R (`f`), `main` root T (`t`) with R read in under `sub/`; M edits `sub/f`, D edits `f`. */
const s10 = (order: 'M-older' | 'D-older'): HistorySpec => {
  const [m, d] = order === 'M-older' ? [EPOCH + 3, EPOCH + 4] : [EPOCH + 4, EPOCH + 3];
  const edited = (word: string): string => `1\n${word}\n3\n`;
  return {
    commits: [
      { name: 'R', parents: [], at: EPOCH + 1, files: { f: edited('base') } },
      { name: 'T', parents: [], at: EPOCH + 1, files: { t: 't\n' } },
      {
        name: 'T2',
        parents: ['T', 'R'],
        at: EPOCH + 2,
        files: { t: 't\n', 'sub/f': edited('base') },
      },
      { name: 'M', parents: ['T2'], at: m, files: { t: 't\n', 'sub/f': edited('M') } },
      { name: 'D', parents: ['R'], at: d, files: { f: edited('D') } },
      { name: 'main', parents: ['M', 'D'], at: EPOCH + 5, files: { sameTreeAs: 'M' } },
      { name: 'dev', parents: ['D', 'M'], at: EPOCH + 5, files: { sameTreeAs: 'D' } },
    ],
    branches: { main: 'main', dev: 'dev' },
  };
};

const run = async (spec: HistorySpec, attempt: Omit<MergeAttempt, 'rev'> = {}): Promise<Ran> => {
  const pair = await makePeerPair('virtual-strategy');
  pairs.push(pair);
  await buildHistory(pair, spec);
  const before = looseObjects(pair.peer);
  const runs = await mergeBoth(pair, { rev: 'dev', ...attempt });
  return { pair, runs, before };
};

/** What HEAD, the index, every work-tree file (nested ones too) and the stop state hold. */
const stateOf = (dir: string) => {
  const names = git(dir, 'ls-files', '--cached', '--others', '--exclude-standard')
    .split('\n')
    .filter((name) => name !== '')
    .sort();
  const message = path.join(dir, '.git', 'MERGE_MSG');
  return {
    head: git(dir, 'rev-parse', 'HEAD'),
    stages: lsStage(dir),
    files: Object.fromEntries(names.map((name) => [name, onDisk(dir, name)])),
    stopped: existsSync(path.join(dir, '.git', 'MERGE_HEAD')),
    message: existsSync(message) ? readFileSync(message, 'latin1') : undefined,
    autoMerge: autoMergeOf(dir),
  };
};

const expectTwins = ({ pair, before }: Ran): void => {
  expect(stateOf(pair.ours)).toEqual(stateOf(pair.peer));
  expect(headReflogSubject(pair.ours)).toBe(headReflogSubject(pair.peer));
  expect(newObjects(pair.ours, before)).toEqual(newObjects(pair.peer, before));
};

/** Eight distinct lines of one file, with an optional edit, so a rename stays similar enough to detect. */
const block = (edited?: number): string =>
  Array.from({ length: 8 }, (_, i) => `f${i + 1}${i + 1 === edited ? ' edited' : ''}\n`).join('');

const MOVED_DIRECTORY = s3(
  { 'a/x': 'x\n', 'a/y': 'y\n' },
  { 'b/x': 'x\n', 'b/y': 'y\n' },
  { 'a/x': 'x\n', 'a/y': 'y\n', 'a/new': 'n\n' },
);
const withConfig = (spec: HistorySpec, key: string, value: string): HistorySpec => ({
  ...spec,
  config: [[key, value]],
});

const RENAMED_AND_EDITED = s3({ f: block() }, { g: block() }, { f: block(3) });
const RENAMED_WITH_EDIT = s3({ f: block() }, { g: block(1) }, { f: block(8) });

const ATTRIBUTES = { '.gitattributes': '* text=auto\n' };
const LINE_ENDINGS = s3(
  { ...ATTRIBUTES, f: 'a\nb\nc\nd\ne\n' },
  { ...ATTRIBUTES, f: 'A\r\nb\r\nc\r\nd\r\ne\r\n' },
  { ...ATTRIBUTES, f: 'a\nb\nc\nd\nE\n' },
);

type Check = (peer: string, ours: string) => void;

const inBothTools =
  (assertOn: (dir: string) => void): Check =>
  (peer, ours) => {
    assertOn(peer);
    assertOn(ours);
  };

const stages = (expected: Readonly<Record<string, string>>): Check =>
  inBothTools((dir) => {
    for (const [name, stage] of Object.entries(expected)) expect(stagesOf(dir, name)).toBe(stage);
  });

const leftOnDisk = (expected: Readonly<Record<string, string | undefined>>): Check =>
  inBothTools((dir) => {
    for (const [name, content] of Object.entries(expected)) expect(onDisk(dir, name)).toBe(content);
  });

interface Row {
  readonly id: string;
  readonly title: string;
  readonly spec: HistorySpec;
  readonly attempt?: Omit<MergeAttempt, 'rev'>;
  readonly exitCode: 0 | 1;
  readonly check: Check;
}

const CONFLICTED_RENAME: Check = (peer, ours) => {
  stages({ f: '13' })(peer, ours);
  leftOnDisk({ g: undefined })(peer, ours);
};

const ROWS: ReadonlyArray<Row> = [
  {
    id: 'I13',
    title: 'M renaming a directory that D adds a file into',
    spec: MOVED_DIRECTORY,
    exitCode: 0,
    check: leftOnDisk({ 'a/x': 'plain x\n', 'a/y': 'plain y\n', 'a/new': undefined }),
  },
  {
    id: 'U4',
    title: 'the same under merge.directoryRenames=true',
    spec: withConfig(MOVED_DIRECTORY, 'merge.directoryRenames', 'true'),
    exitCode: 0,
    check: leftOnDisk({ 'a/x': 'plain x\n', 'a/y': 'plain y\n', 'a/new': undefined }),
  },
  {
    id: 'U4c',
    title: 'the same under merge.directoryRenames=conflict',
    spec: withConfig(MOVED_DIRECTORY, 'merge.directoryRenames', 'conflict'),
    exitCode: 0,
    check: leftOnDisk({ 'a/x': 'plain x\n', 'a/y': 'plain y\n', 'a/new': undefined }),
  },
  {
    id: 'U1',
    title: 'a subtree merge where M is the older base',
    spec: s10('M-older'),
    attempt: { options: ['subtree'] },
    exitCode: 1,
    check: stages({ 'sub/f': '123' }),
  },
  {
    id: 'U1d',
    title: 'a subtree merge where D is the older base',
    spec: s10('D-older'),
    attempt: { options: ['subtree'] },
    exitCode: 1,
    check: stages({ 'sub/f': '123' }),
  },
  {
    id: 'U1s',
    title: 'a -s subtree merge where M is the older base',
    spec: s10('M-older'),
    attempt: { strategy: 'subtree' },
    exitCode: 1,
    check: stages({ 'sub/f': '123' }),
  },
  {
    id: 'U1ds',
    title: 'a -s subtree merge where D is the older base',
    spec: s10('D-older'),
    attempt: { strategy: 'subtree' },
    exitCode: 1,
    check: stages({ 'sub/f': '123' }),
  },
  {
    id: 'U2',
    title: 'a CRLF rewrite against an LF edit under -X renormalize',
    spec: LINE_ENDINGS,
    attempt: { options: ['renormalize'] },
    exitCode: 0,
    check: leftOnDisk({ f: 'plain a\nb\nc\nd\ne\n' }),
  },
  {
    id: 'U2c',
    title: 'a CRLF rewrite against an LF edit under merge.renormalize=true',
    spec: withConfig(LINE_ENDINGS, 'merge.renormalize', 'true'),
    exitCode: 0,
    check: leftOnDisk({ f: 'plain a\nb\nc\nd\ne\n' }),
  },
  {
    id: "U2'",
    title: 'a CRLF rewrite against an LF edit without renormalize',
    spec: LINE_ENDINGS,
    exitCode: 1,
    check: stages({ f: '123' }),
  },
  {
    id: 'U3',
    title: 'a rename against an edit under -X no-renames',
    spec: RENAMED_AND_EDITED,
    attempt: { options: ['no-renames'] },
    exitCode: 1,
    check: stages({ f: '13' }),
  },
  {
    id: 'U3c',
    title: 'a rename against an edit under merge.renames=false',
    spec: withConfig(RENAMED_AND_EDITED, 'merge.renames', 'false'),
    exitCode: 1,
    check: stages({ f: '13' }),
  },
  {
    id: "U3'",
    title: 'a rename with an edit under -X find-renames=95%',
    spec: RENAMED_WITH_EDIT,
    attempt: { options: ['find-renames=95%'] },
    exitCode: 1,
    check: CONFLICTED_RENAME,
  },
  {
    id: "U3''",
    title: 'a rename with an edit under the default threshold',
    spec: RENAMED_WITH_EDIT,
    exitCode: 0,
    check: leftOnDisk({ f: `plain ${block()}`, g: undefined }),
  },
  {
    id: "U3''c",
    title: 'a rename with an edit under -X find-renames=50%',
    spec: RENAMED_WITH_EDIT,
    attempt: { options: ['find-renames=50%'] },
    exitCode: 0,
    check: leftOnDisk({ f: `plain ${block()}`, g: undefined }),
  },
];

describe.skipIf(!GIT_AVAILABLE)(
  'merge interop — the outer settings the inner merge of the merge bases keeps',
  () => {
    describe.each(ROWS)('Given $id: $title', ({ spec, attempt, exitCode, check }) => {
      describe('When merging dev on main', () => {
        it('Then both tools end in the same state with the same new objects', async () => {
          // Arrange
          const sut = run;

          // Act
          const result = await sut(spec, attempt);

          // Assert
          expect(result.runs.exitCode).toBe(exitCode);
          expect(result.runs.outcome).toBe(exitCode === 0 ? 'merge' : 'conflict');
          expectTwins(result);
        });

        it('Then the work tree and index are the ones git settles', async () => {
          // Arrange
          const sut = run;

          // Act
          const result = await sut(spec, attempt);

          // Assert
          expect(result.runs.exitCode).toBe(exitCode);
          check(result.pair.peer, result.pair.ours);
        });
      });
    });
  },
);
