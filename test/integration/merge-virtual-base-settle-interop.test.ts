/**
 * Cross-tool interop — what the inner merge of two merge bases settles into the virtual base, for
 * every kind of conflict a path can hold. Both tools merge byte-identical criss-cross histories
 * (O, then M on main and D on dev, cross-merged by `-s ours`), so the index stages, the work tree
 * and the new loose objects, which reveal the virtual tree, compare byte for byte.
 *
 * @proves
 *   surface:        repo.merge.run
 *   bucket:         cross-tool-interop
 *   unique:         the entries of the virtual merge base git writes for conflicting, binary, renamed and driven paths
 *   interopSurface: merge
 */
import { afterEach, describe, expect, it } from 'vitest';
import { GIT_AVAILABLE, lsStage, makePeerPair, type PeerPair } from './interop-helpers.js';
import { onDisk, POSIX, stagesOf, twinState } from './merge-twin-fixtures.js';
import {
  body,
  buildHistory,
  EPOCH,
  type Files,
  type HistorySpec,
  headReflogSubject,
  looseObjects,
  type MergeRuns,
  mergeBoth,
  newObjects,
  stageBlob,
  stageBlobId,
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
const s3 = (
  o: Files,
  m: Files,
  d: Files,
  config: HistorySpec['config'] = [],
  prepare?: HistorySpec['prepare'],
): HistorySpec => ({
  commits: [
    { name: 'O', parents: [], at: EPOCH + 1, files: { k: 'k\n', ...o } },
    { name: 'D', parents: ['O'], at: EPOCH + 2, files: { k: 'k\n', ...d } },
    { name: 'M', parents: ['O'], at: EPOCH + 3, files: { k: 'k\n', ...m } },
    { name: 'main', parents: ['M', 'D'], at: EPOCH + 4, files: { sameTreeAs: 'M' } },
    { name: 'dev', parents: ['D', 'M'], at: EPOCH + 4, files: { sameTreeAs: 'D' } },
  ],
  branches: { main: 'main', dev: 'dev' },
  config,
  ...(prepare === undefined ? {} : { prepare }),
});

const run = async (spec: HistorySpec): Promise<Ran> => {
  const pair = await makePeerPair('virtual-settle');
  pairs.push(pair);
  await buildHistory(pair, spec);
  const before = looseObjects(pair.peer);
  const runs = await mergeBoth(pair, { rev: 'dev' });
  return { pair, runs, before };
};

const expectTwins = ({ pair, before }: Ran): void => {
  expect(twinState(pair.ours)).toEqual(twinState(pair.peer));
  expect(headReflogSubject(pair.ours)).toBe(headReflogSubject(pair.peer));
  expect(newObjects(pair.ours, before)).toEqual(newObjects(pair.peer, before));
};

const framed = (middle: string): string => `1\n${middle}3\n`;
const innerPair = (first: string, second: string): string =>
  framed(
    `<<<<<<<<< Temporary merge branch 1\n${first}\n=========\n${second}\n>>>>>>>>> Temporary merge branch 2\n`,
  );
const text = (word: string): string => body('text', word) as string;
const EMPTY_BLOB = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';

/** Eight distinct lines of one file, with an optional edit, so a rename stays similar enough to detect. */
const block = (name: string, edited?: number): string =>
  Array.from({ length: 8 }, (_, i) => `${name}${i + 1}${i + 1 === edited ? ' edited' : ''}\n`).join(
    '',
  );

const attributes = (line: string): Files => ({ '.gitattributes': line });
const withAttributes = (line: string, f: Files): Files => ({ ...attributes(line), ...f });

type Check = (peer: string, ours: string) => void;

const inBothTools =
  (assertOn: (dir: string) => void): Check =>
  (peer, ours) => {
    assertOn(peer);
    assertOn(ours);
  };

const stage1Text = (name: string, expected: string): Check =>
  inBothTools((dir) => {
    expect(stageBlob(dir, 1, name)).toBe(expected);
  });

const stage1Mode = (name: string, mode: string): Check =>
  inBothTools((dir) => {
    expect(lsStage(dir)).toMatch(new RegExp(`^${mode} [0-9a-f]+ 1\\t${name}$`, 'm'));
  });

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
  readonly exitCode: 0 | 1;
  readonly check: Check;
  readonly posixOnly?: boolean;
}

const DRIVEN = 'echo DRV > %A; exit 1';
const MARKING = 'echo ran >> ran.txt; echo driven > %A; exit 1';
const OTHER = 'echo L=%L X=%X >> other.txt; echo other > %A; exit 1';
const RAN_ONCE = { 'ran.txt': 'plain ran\n' };

const recursiveRow = (
  id: string,
  recursive: string,
  stage1: string,
  extra: Row['check'] = () => undefined,
): Row => ({
  id,
  title: `a driver whose merge.drv.recursive is ${recursive}`,
  spec: s3(
    withAttributes('f merge=drv\n', { f: text('base') }),
    withAttributes('f merge=drv\n', { f: text('M') }),
    withAttributes('f merge=drv\n', { f: text('D') }),
    [
      ['merge.drv.driver', MARKING],
      ['merge.drv.recursive', recursive],
      ['merge.other.driver', OTHER],
    ],
  ),
  exitCode: 1,
  check: (peer, ours) => {
    stage1Text('f', stage1)(peer, ours);
    leftOnDisk(RAN_ONCE)(peer, ours);
    extra(peer, ours);
  },
});

const linkTo = (target: string) => ({ mode: '120000', content: target }) as const;
const commitOf = (digit: string) => ({ mode: '160000', content: digit.repeat(40) }) as const;
const LINK = linkTo('base target');
const LINK_PAIR = [linkTo('one target'), linkTo('two target')] as const;
const GITLINK_PAIR = [commitOf('1'), commitOf('2')] as const;

/** Nothing but the base settles `f`, so the outer merge meets the same conflict again. */
const settledToBase = (
  id: string,
  title: string,
  base: Files,
  [one, two]: readonly [Files[string], Files[string]],
  held: string,
): ReadonlyArray<Row> =>
  (
    [
      ['a', one, two],
      ['b', two, one],
    ] as const
  ).map(([way, m, d]) => ({
    id: `${id}${way}`,
    title,
    spec: s3(base, { f: m }, { f: d }),
    exitCode: 1,
    posixOnly: true,
    check: stages({ f: held }),
  }));

const ROWS: ReadonlyArray<Row> = [
  {
    id: 'I1',
    title: 'a content conflict',
    spec: s3({ f: text('base') }, { f: text('M') }, { f: text('D') }),
    exitCode: 1,
    check: stage1Text('f', innerPair('D', 'M')),
  },
  {
    id: 'I2',
    title: 'a modify/delete conflict',
    spec: s3({ f: text('base') }, { f: text('M') }, {}),
    exitCode: 1,
    check: (peer, ours) => {
      stage1Text('f', text('base'))(peer, ours);
      stages({ f: '12' })(peer, ours);
    },
  },
  {
    id: 'I4',
    title: 'an add/add text conflict with no base',
    spec: s3({}, { f: text('M') }, { f: text('D') }),
    exitCode: 1,
    check: stage1Text('f', innerPair('D', 'M')),
  },
  {
    id: 'I5',
    title: 'an add/add binary conflict with no base',
    spec: s3({}, { f: body('binary', 'M') }, { f: body('binary', 'D') }),
    exitCode: 1,
    check: inBothTools((dir) => {
      expect(stageBlobId(dir, 1, 'f')).toBe(EMPTY_BLOB);
    }),
  },
  {
    id: 'I6',
    title: 'binary content changed on both sides',
    spec: s3({ f: body('binary', 'base') }, { f: body('binary', 'M') }, { f: body('binary', 'D') }),
    exitCode: 1,
    check: inBothTools((dir) => {
      expect(stageBlob(dir, 1, 'f')).toBe('\0base\n');
    }),
  },
  {
    id: 'I7',
    title: 'a content conflict where M made the file executable',
    spec: s3({ f: text('base') }, { f: { mode: '100755', content: text('M') } }, { f: text('D') }),
    exitCode: 1,
    posixOnly: true,
    check: stage1Mode('f', '100755'),
  },
  {
    id: 'I8',
    title: 'the same content with M executable and D plain, and no base',
    spec: s3({}, { f: { mode: '100755', content: text('same') } }, { f: text('same') }),
    exitCode: 0,
    posixOnly: true,
    check: leftOnDisk({ f: `exec ${text('same')}` }),
  },
  {
    id: 'I9',
    title: 'a file on M against a symlink on D, and no base',
    spec: s3({}, { f: text('M') }, { f: { mode: '120000', content: 'target' } }),
    exitCode: 1,
    posixOnly: true,
    check: stages({ f: '3', 'f~HEAD': '2' }),
  },
  {
    id: 'I10',
    title: 'a file on M against a symlink on D, over a file',
    spec: s3({ f: text('base') }, { f: text('M') }, { f: { mode: '120000', content: 'target' } }),
    exitCode: 1,
    posixOnly: true,
    check: stages({ f: '3', 'f~HEAD': '12' }),
  },
  {
    id: 'I11',
    title: 'a file on M against a directory on D',
    spec: s3({}, { f: text('M') }, { 'f/x': text('D') }),
    exitCode: 1,
    check: stages({ f: '12' }),
  },
  {
    id: 'I12',
    title: 'M renaming a file that D edits',
    spec: s3({ f: block('f') }, { g: block('f') }, { f: block('f', 3) }),
    exitCode: 0,
    check: leftOnDisk({ f: `plain ${block('f')}`, g: undefined }),
  },
  {
    id: 'I14',
    title: 'M renaming a file that D deletes',
    spec: s3({ f: block('f') }, { g: block('f') }, {}),
    exitCode: 0,
    check: leftOnDisk({ f: undefined, g: undefined }),
  },
  {
    id: 'I14e',
    title: 'M renaming a file with an edit, and D deleting it',
    spec: s3({ f: block('f') }, { g: block('f', 3) }, {}),
    exitCode: 1,
    check: (peer, ours) => {
      stage1Text('g', block('f'))(peer, ours);
      stages({ g: '12' })(peer, ours);
    },
  },
  {
    id: 'I14d',
    title: 'D renaming a file with an edit, and M deleting it',
    spec: s3({ f: block('f') }, {}, { g: block('f', 3) }),
    exitCode: 1,
    check: (peer, ours) => {
      stage1Text('g', block('f'))(peer, ours);
      stages({ g: '13' })(peer, ours);
    },
  },
  {
    id: 'I14m',
    title: 'M renaming a file and making it executable, and D deleting it',
    spec: s3({ f: block('f') }, { g: { mode: '100755', content: block('f') } }, {}),
    exitCode: 1,
    posixOnly: true,
    check: (peer, ours) => {
      stage1Mode('g', '100644')(peer, ours);
      stages({ g: '12' })(peer, ours);
    },
  },
  {
    id: 'I11e',
    title: 'an edited file on M against a directory on D',
    spec: s3({ f: text('base') }, { f: text('M') }, { 'f/x': text('D') }),
    exitCode: 0,
    check: leftOnDisk({ f: `plain ${text('M')}` }),
  },
  {
    id: 'I11d',
    title: 'a directory on M against an edited file on D',
    spec: s3({ f: text('base') }, { 'f/x': text('M') }, { f: text('D') }),
    exitCode: 0,
    check: leftOnDisk({ f: `plain ${text('D')}` }),
  },
  {
    id: 'I15',
    title: 'M and D renaming a file to different paths',
    spec: s3({ f: block('f') }, { g: block('f') }, { h: block('f') }),
    exitCode: 0,
    check: leftOnDisk({ f: undefined, g: undefined, h: undefined }),
  },
  {
    id: 'I16',
    title: 'a driver that writes its output and fails',
    spec: s3(
      withAttributes('f merge=drv\n', { f: text('base') }),
      withAttributes('f merge=drv\n', { f: text('M') }),
      withAttributes('f merge=drv\n', { f: text('D') }),
      [['merge.drv.driver', DRIVEN]],
    ),
    exitCode: 1,
    check: stage1Text('f', 'DRV\n'),
  },
  {
    id: 'I17',
    title: 'the union driver',
    spec: s3(
      withAttributes('f merge=union\n', { f: text('base') }),
      withAttributes('f merge=union\n', { f: text('M') }),
      withAttributes('f merge=union\n', { f: text('D') }),
    ),
    exitCode: 0,
    check: leftOnDisk({ f: 'plain 1\nM\nD\n3\n' }),
  },
  {
    id: 'I18',
    title: 'the binary driver on text',
    spec: s3(
      withAttributes('f merge=binary\n', { f: text('base') }),
      withAttributes('f merge=binary\n', { f: text('M') }),
      withAttributes('f merge=binary\n', { f: text('D') }),
    ),
    exitCode: 1,
    check: stage1Text('f', text('base')),
  },
  recursiveRow('I19', 'binary', text('base')),
  recursiveRow('I20', 'text', innerPair('D', 'M')),
  recursiveRow('I21', 'union', '1\nD\nM\n3\n'),
  recursiveRow(
    'I22',
    'other',
    'other\n',
    leftOnDisk({ 'other.txt': 'plain L=9 X=Temporary merge branch 1\n' }),
  ),
  {
    id: 'U6',
    title: 'M and D renaming different files to one path',
    spec: s3(
      { a: block('a'), b: block('b') },
      { c: block('a'), b: block('b') },
      { a: block('a'), c: block('b') },
    ),
    exitCode: 1,
    check: stages({ c: '123', a: '0', b: '0' }),
  },
  {
    id: 'U6e',
    title: 'M and D renaming different files to one path, each also editing it',
    spec: s3(
      { a: block('a'), b: block('b') },
      { c: block('a', 2), b: block('b') },
      { a: block('a'), c: block('b', 7) },
    ),
    exitCode: 1,
    check: stages({ c: '123', a: '0', b: '0' }),
  },
  ...settledToBase('L1', 'a symlink each side points elsewhere', { f: LINK }, LINK_PAIR, '123'),
  ...settledToBase('L2', 'a symlink each side adds', {}, LINK_PAIR, '23'),
  ...settledToBase('L3', 'a file each side turns into a symlink', { f: 'f\n' }, LINK_PAIR, '123'),
  ...settledToBase('L4', 'a gitlink each side adds', {}, GITLINK_PAIR, '23'),
];

describe.skipIf(!GIT_AVAILABLE)(
  'merge interop — what the inner merge settles into the virtual base',
  () => {
    describe.each(ROWS)('Given $id: $title', ({ spec, exitCode, check, posixOnly }) => {
      describe.skipIf(posixOnly === true && !POSIX)('When merging dev on main', () => {
        it('Then both tools end in the same state with the same new objects', async () => {
          // Arrange
          const sut = run;

          // Act
          const result = await sut(spec);

          // Assert
          expect(result.runs.exitCode).toBe(exitCode);
          expect(result.runs.outcome).toBe(exitCode === 0 ? 'merge' : 'conflict');
          expectTwins(result);
        });

        it('Then the virtual base entry is the one git settles', async () => {
          // Arrange
          const sut = run;

          // Act
          const result = await sut(spec);

          // Assert
          expect(result.runs.exitCode).toBe(exitCode);
          check(result.pair.peer, result.pair.ours);
        });
      });
    });

    describe('Given a gitlink changed on both bases over a third commit', () => {
      describe('When merging dev on main', () => {
        const commitId = (digit: string): string => digit.repeat(40);
        const sub = (digit: string): Files => ({
          sub: { mode: '160000', content: commitId(digit) },
        });

        it('Then git conflicts on the gitlink and tsgit refuses it as a known divergence', async () => {
          // Arrange
          const spec = s3(sub('1'), sub('2'), sub('3'));
          const sut = run;

          // Act
          const result = await sut(spec);

          // Assert
          expect(stagesOf(result.pair.peer, 'sub')).toBe('123');
          expect(result.runs).toEqual({ exitCode: 1, outcome: 'UNSUPPORTED_OPERATION' });
        });
      });
    });
  },
);
