/**
 * Cross-tool interop — merging several heads. One history is built with
 * canonical git, copied, then merged by `git merge --no-edit <heads>` in one
 * copy and `repo.merge.run({ rev: [...] })` in the other under a pinned
 * identity and date: the octopus commit, its reflog note, and a conflicted
 * merge's MERGE_HEAD, MERGE_MSG and index must agree.
 *
 * @proves
 *   surface:        repo.merge.run
 *   bucket:         cross-tool-interop
 *   unique:         merge of several heads follows git's reduce_heads and octopus strategy
 *   interopSurface: merge
 */
import { chmodSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { cp, readFile } from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MergeRunInput } from '../../src/application/commands/index.js';
import type { TsgitError } from '../../src/domain/error.js';
import type { AuthorIdentity } from '../../src/domain/objects/index.js';
import { openRepository } from '../../src/index.node.js';
import {
  GIT_AVAILABLE,
  makePeerPair,
  type PeerPair,
  runGit,
  runGitEnv,
  tryRunGitWithExit,
} from './interop-helpers.js';
import { mergeFileLabelsOf, withMergeFileLabelsNamed } from './merge-file-labels.js';
import { stopState } from './rename-twin-fixtures.js';

const IDENTITY: AuthorIdentity = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

const COMMIT_ENV: NodeJS.ProcessEnv = {
  ...runGitEnv(),
  GIT_AUTHOR_NAME: IDENTITY.name,
  GIT_AUTHOR_EMAIL: IDENTITY.email,
  GIT_AUTHOR_DATE: `${IDENTITY.timestamp} ${IDENTITY.timezoneOffset}`,
  GIT_COMMITTER_NAME: IDENTITY.name,
  GIT_COMMITTER_EMAIL: IDENTITY.email,
  GIT_COMMITTER_DATE: `${IDENTITY.timestamp} ${IDENTITY.timezoneOffset}`,
};

const git = (dir: string, ...args: ReadonlyArray<string>): string =>
  runGit(['-C', dir, ...args], { env: COMMIT_ENV }).trim();

const commitFile = (dir: string, name: string, content: string): void => {
  writeFileSync(path.join(dir, name), content);
  git(dir, 'add', name);
  git(dir, 'commit', '-q', '-m', name);
};

/** a; b1..b3 each add a file; c1 rewrites m; main rewrites m too. */
const buildHistory = (dir: string): void => {
  runGit(['init', '-q', '-b', 'main', dir]);
  commitFile(dir, 'a', 'a\n');
  commitFile(dir, 'm', 'm\n');
  for (const branch of ['b1', 'b2', 'b3', 'c1']) {
    git(dir, 'checkout', '-q', '-b', branch, 'main');
    commitFile(dir, branch === 'c1' ? 'm' : branch, `${branch}\n`);
  }
  git(dir, 'checkout', '-q', 'main');
  commitFile(dir, 'm', 'm2\n');
};

describe.skipIf(!GIT_AVAILABLE)('merge interop — several heads', () => {
  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('merge-octopus');
    buildHistory(pair.peer);
    await cp(pair.peer, pair.ours, { recursive: true });
  });

  afterEach(async () => {
    await pair.dispose();
  });

  /** Each tool merges `heads`; tsgit's result, or its refusal, is returned. */
  const mergeBoth = async (
    heads: ReadonlyArray<string>,
    options: {
      readonly allowUnrelatedHistories?: boolean;
      readonly fastForward?: 'never';
    } = {},
  ): Promise<unknown> => {
    const allow = options.allowUnrelatedHistories === true ? ['--allow-unrelated-histories'] : [];
    const noFf = options.fastForward === 'never' ? ['--no-ff'] : [];
    tryRunGitWithExit(['-C', pair.peer, 'merge', '-q', '--no-edit', ...allow, ...noFf, ...heads], {
      env: COMMIT_ENV,
    });
    const repo = await openRepository({ cwd: pair.ours });
    try {
      return await repo.merge.run({
        rev: heads,
        author: IDENTITY,
        committer: IDENTITY,
        ...options,
      });
    } catch (error) {
      return error;
    } finally {
      await repo.dispose();
    }
  };

  const both = (...args: ReadonlyArray<string>): readonly [string, string] => [
    git(pair.ours, ...args),
    git(pair.peer, ...args),
  ];

  const gitFile = async (name: string): Promise<readonly [string, string]> => [
    await readFile(path.join(pair.ours, '.git', name), 'utf8'),
    await readFile(path.join(pair.peer, '.git', name), 'utf8'),
  ];

  describe.each([
    ['three diverged branches', ['b1', 'b2', 'b3']],
    ['a repeated branch', ['b1', 'b1', 'b2']],
    ['branches alongside main itself', ['b1', 'main', 'b2']],
  ])('Given %s', (_label, heads) => {
    describe('When both tools merge them', () => {
      it('Then the merge commits and their reflog notes are identical', async () => {
        // Arrange
        const sut = mergeBoth;

        // Act
        await sut(heads);

        // Assert
        const [result, expected] = both('log', '-1', '-g', '--format=%H %gs', 'HEAD');
        expect(result).toBe(expected);
      });
    });
  });

  describe('Given the last head conflicts with main', () => {
    describe('When both tools merge b1, b2 and c1', () => {
      it('Then MERGE_HEAD, MERGE_MSG and the index are identical', async () => {
        // Arrange
        const sut = mergeBoth;

        // Act
        await sut(['b1', 'b2', 'c1']);

        // Assert
        const [mergeHead, expectedMergeHead] = await gitFile('MERGE_HEAD');
        expect(mergeHead).toBe(expectedMergeHead);
        const [mergeMsg, expectedMergeMsg] = await gitFile('MERGE_MSG');
        expect(mergeMsg).toBe(expectedMergeMsg);
        const [index, expectedIndex] = both('ls-files', '-s');
        expect(index).toBe(expectedIndex);
      });
    });
  });

  describe('Given the last head conflicted and m was resolved', () => {
    describe('When both tools commit the resolution', () => {
      it('Then the commits record HEAD and every head alike', async () => {
        // Arrange
        await mergeBoth(['b1', 'b2', 'c1']);
        for (const dir of [pair.ours, pair.peer]) {
          writeFileSync(path.join(dir, 'm'), 'r\n');
          git(dir, 'add', 'm');
        }
        git(pair.peer, 'commit', '-q', '-m', 'resolved');
        const repo = await openRepository({ cwd: pair.ours });
        const sut = repo.commit;

        // Act
        try {
          await sut({ message: 'resolved', author: IDENTITY, committer: IDENTITY });
        } finally {
          await repo.dispose();
        }

        // Assert
        const [result, expected] = both('rev-parse', 'HEAD');
        expect(result).toBe(expected);
      });
    });
  });

  describe('Given the first head conflicts with main', () => {
    describe('When both tools merge c1, b1 and b2', () => {
      it('Then both refuse the octopus and leave HEAD and the tree untouched', async () => {
        // Arrange
        const sut = mergeBoth;

        // Act
        const result = await sut(['c1', 'b1', 'b2']);

        // Assert
        expect((result as TsgitError).data).toEqual({
          code: 'OCTOPUS_MERGE_FAILED',
          head: 'c1',
          reason: 'conflict-before-last-head',
        });
        const [status, expectedStatus] = both('status', '--porcelain');
        expect(status).toBe(expectedStatus);
        const [head, expectedHead] = both('rev-parse', 'HEAD');
        expect(head).toBe(expectedHead);
      });
    });
  });

  describe('Given a root sharing no history with main', () => {
    const addOrphan = (): void => {
      for (const dir of [pair.ours, pair.peer]) {
        git(dir, 'checkout', '-q', '--orphan', 'orphan');
        git(dir, 'rm', '-rfq', '.');
        commitFile(dir, 'o', 'o\n');
        git(dir, 'checkout', '-q', 'main');
      }
    };

    describe.each([
      ['the orphan alone', ['orphan']],
      ['b1 and the orphan', ['b1', 'orphan']],
    ])('When both tools merge %s', (_label, heads) => {
      it('Then both refuse after recording ORIG_HEAD alike', async () => {
        // Arrange
        addOrphan();
        const sut = mergeBoth;

        // Act
        const result = await sut(heads);

        // Assert
        expect((result as TsgitError).data).toEqual({ code: 'UNRELATED_HISTORIES' });
        const [origHead, expectedOrigHead] = await gitFile('ORIG_HEAD');
        expect(origHead).toBe(expectedOrigHead);
        const [status, expectedStatus] = both('status', '--porcelain');
        expect(status).toBe(expectedStatus);
      });
    });

    describe('When both tools merge the orphan allowing unrelated histories', () => {
      it('Then the merge commits and their reflog notes are identical', async () => {
        // Arrange
        addOrphan();
        const sut = mergeBoth;

        // Act
        await sut(['orphan'], { allowUnrelatedHistories: true });

        // Assert
        const [result, expected] = both('log', '-1', '-g', '--format=%H %gs', 'HEAD');
        expect(result).toBe(expected);
      });
    });

    describe('When both tools merge b1 and the orphan allowing unrelated histories', () => {
      it("Then both stop at the orphan with git's MERGE_HEAD, MERGE_MSG and index", async () => {
        // Arrange
        addOrphan();
        const sut = mergeBoth;

        // Act
        const result = await sut(['b1', 'orphan'], { allowUnrelatedHistories: true });

        // Assert
        expect(result).toMatchObject({ kind: 'conflict', conflicts: [] });
        for (const name of ['MERGE_HEAD', 'MERGE_MSG']) {
          const [file, expectedFile] = await gitFile(name);
          expect(file).toBe(expectedFile);
        }
        const [index, expectedIndex] = both('ls-files', '-s');
        expect(index).toBe(expectedIndex);
        const [status, expectedStatus] = both('status', '--porcelain');
        expect(status).toBe(expectedStatus);
      });
    });

    describe.each([
      ['by default', {}],
      ['never fast-forwarding', { fastForward: 'never' as const }],
    ])('When both tools merge ahead and the orphan %s, then commit', (_mode, extra) => {
      it('Then MERGE_MODE and the resolving commits are identical', async () => {
        // Arrange
        addOrphan();
        for (const dir of [pair.ours, pair.peer]) {
          git(dir, 'checkout', '-q', '-b', 'ahead', 'main');
          commitFile(dir, 'h', 'h\n');
          git(dir, 'checkout', '-q', 'main');
        }
        await mergeBoth(['ahead', 'orphan'], { allowUnrelatedHistories: true, ...extra });
        git(pair.peer, 'commit', '-q', '-m', 'resolved');
        const repo = await openRepository({ cwd: pair.ours });
        const sut = repo.commit;

        // Act
        try {
          await sut({ message: 'resolved', author: IDENTITY, committer: IDENTITY });
        } finally {
          await repo.dispose();
        }

        // Assert
        const [result, expected] = both('cat-file', 'commit', 'HEAD');
        expect(result).toBe(expected);
      });
    });

    describe('When both tools merge ahead and the orphan never fast-forwarding', () => {
      it('Then MERGE_MODE bytes are identical', async () => {
        // Arrange
        addOrphan();
        for (const dir of [pair.ours, pair.peer]) {
          git(dir, 'checkout', '-q', '-b', 'ahead', 'main');
          commitFile(dir, 'h', 'h\n');
          git(dir, 'checkout', '-q', 'main');
        }
        const sut = mergeBoth;

        // Act
        await sut(['ahead', 'orphan'], { allowUnrelatedHistories: true, fastForward: 'never' });

        // Assert
        const [mode, expectedMode] = await gitFile('MERGE_MODE');
        expect(mode).toBe(expectedMode);
      });
    });
  });

  describe('Given a head whose parent the store lacks, alongside b1', () => {
    describe('When both tools merge them', () => {
      it("Then both log the parse failure and stay up to date with git's ORIG_HEAD", async () => {
        // Arrange
        const tree = git(pair.peer, 'rev-parse', 'main^{tree}');
        const body = [
          `tree ${tree}`,
          `parent cd${'0'.repeat(38)}`,
          'author Ada <ada@example.com> 1700000000 +0000',
          'committer Ada <ada@example.com> 1700000000 +0000',
          '',
          'broken',
          '',
        ].join('\n');
        const ids = [pair.ours, pair.peer].map((dir) =>
          runGit(['-C', dir, 'hash-object', '-t', 'commit', '-w', '--stdin'], {
            input: body,
            env: COMMIT_ENV,
          }).trim(),
        );
        const sut = mergeBoth;

        // Act
        const result = await sut([ids[0]!, 'b1']);

        // Assert
        expect(result).toEqual({ kind: 'up-to-date', id: git(pair.ours, 'rev-parse', 'main') });
        const [head, expectedHead] = both('rev-parse', 'HEAD');
        expect(head).toBe(expectedHead);
        const [origHead, expectedOrigHead] = await gitFile('ORIG_HEAD');
        expect(origHead).toBe(expectedOrigHead);
      });
    });
  });

  describe('Given a binary file the last head also changes', () => {
    const [BASE, OURS, THEIRS] = ['b\0\n', 'o\0\n', 't\0\n'];

    /** `x1` adds a file and `x2` writes THEIRS at f; `ourChange` is then committed on main. */
    const addBinary = (ourChange: (dir: string) => void): void => {
      for (const dir of [pair.ours, pair.peer]) {
        commitFile(dir, 'f', BASE);
        git(dir, 'branch', 'x2');
        git(dir, 'checkout', '-q', '-b', 'x1');
        commitFile(dir, 'x1', 'x1\n');
        git(dir, 'checkout', '-q', 'x2');
        commitFile(dir, 'f', THEIRS);
        git(dir, 'checkout', '-q', 'main');
        ourChange(dir);
      }
    };

    const makeExecutable = (dir: string): void => {
      git(dir, 'update-index', '--chmod=+x', 'f');
      chmodSync(path.join(dir, 'f'), 0o755);
      git(dir, 'commit', '-q', '-m', 'mode');
    };

    const fileModeAndBytes = (dir: string): string => {
      const at = path.join(dir, 'f');
      return `${statSync(at).mode & 0o100} ${readFileSync(at, 'latin1')}`;
    };

    const expectConflictAlike = (result: unknown): void => {
      expect((result as { readonly kind: string }).kind).toBe('conflict');
      const [index, expectedIndex] = both('ls-files', '-s');
      expect(expectedIndex).toMatch(/ 1\tf\n.* 2\tf\n.* 3\tf\n/);
      expect(index).toBe(expectedIndex);
      expect(fileModeAndBytes(pair.ours)).toBe(fileModeAndBytes(pair.peer));
    };

    describe('When both tools merge it against a mode change', () => {
      it.skipIf(process.platform === 'win32')('Then both still conflict', async () => {
        // Arrange
        addBinary(makeExecutable);
        const sut = mergeBoth;

        // Act
        const result = await sut(['x1', 'x2']);

        // Assert
        expectConflictAlike(result);
      });
    });

    describe('When both tools merge it against a change deleted from disk', () => {
      it('Then both conflict and write the file alike', async () => {
        // Arrange
        addBinary((dir) => {
          commitFile(dir, 'f', OURS);
          unlinkSync(path.join(dir, 'f'));
        });
        const sut = mergeBoth;

        // Act
        const result = await sut(['x1', 'x2']);

        // Assert
        expectConflictAlike(result);
      });
    });
  });
});

type Shape = 'content' | 'two-files' | 'binary' | 'rename' | 'moddel';
type Style = 'merge' | 'diff3' | 'zdiff3';

interface LabelRow {
  readonly title: string;
  readonly shape: Shape;
  readonly style: Style;
  readonly gitArgs: ReadonlyArray<string>;
  readonly run: Pick<MergeRunInput, 'rev' | 'strategy'>;
  readonly exitCode: number;
  readonly verdict: Readonly<Record<string, unknown>>;
  /** Labels each conflicted file holds, by file; `undefined` for a row that compares the files raw. */
  readonly labelled: Readonly<Record<string, number>> | undefined;
}

const OCTOPUS_RUN = { rev: ['u2', 'u'] };
const OCTOPUS_ARGS = ['merge', '--no-edit', 'u2', 'u'];
const RESOLVE_RUN = { rev: 'u', strategy: 'resolve' };
const RESOLVE_ARGS = ['merge', '--no-edit', '-s', 'resolve', 'u'];
const CONTENT_VERDICT = { kind: 'conflict', conflicts: [{ path: 'c', type: 'content' }] };

const labelRow = (
  title: string,
  shape: Shape,
  style: Style,
  via: 'octopus' | 'resolve',
  labelled: number,
): LabelRow => ({
  title,
  shape,
  style,
  gitArgs: via === 'octopus' ? OCTOPUS_ARGS : RESOLVE_ARGS,
  run: via === 'octopus' ? OCTOPUS_RUN : RESOLVE_RUN,
  exitCode: 1,
  verdict: CONTENT_VERDICT,
  labelled: shape === 'two-files' ? { c: labelled, m: labelled } : { c: labelled },
});

const plainRow = (
  title: string,
  shape: Shape,
  gitArgs: ReadonlyArray<string>,
  run: LabelRow['run'],
  exitCode: number,
  verdict: Readonly<Record<string, unknown>>,
  labelled: LabelRow['labelled'],
): LabelRow => ({ title, shape, style: 'merge', gitArgs, run, exitCode, verdict, labelled });

const LABEL_ROWS: ReadonlyArray<LabelRow> = [
  labelRow('content, merge', 'content', 'merge', 'octopus', 2),
  labelRow('content, diff3', 'content', 'diff3', 'octopus', 3),
  labelRow('content, zdiff3', 'content', 'zdiff3', 'octopus', 3),
  {
    ...labelRow('two files, merge', 'two-files', 'merge', 'octopus', 2),
    verdict: {
      kind: 'conflict',
      conflicts: [
        { path: 'c', type: 'content' },
        { path: 'm', type: 'content' },
      ],
    },
  },
  labelRow('resolve, merge', 'content', 'merge', 'resolve', 2),
  labelRow('resolve, diff3', 'content', 'diff3', 'resolve', 3),
  plainRow(
    'binary',
    'binary',
    OCTOPUS_ARGS,
    OCTOPUS_RUN,
    1,
    { kind: 'conflict', conflicts: [{ path: 'bin', type: 'content' }] },
    {},
  ),
  plainRow(
    'rename against a change',
    'rename',
    OCTOPUS_ARGS,
    OCTOPUS_RUN,
    1,
    { kind: 'conflict', conflicts: [{ path: 'c', type: 'modify-delete' }] },
    {},
  ),
  plainRow(
    'modify and delete',
    'moddel',
    OCTOPUS_ARGS,
    OCTOPUS_RUN,
    1,
    { kind: 'conflict', conflicts: [{ path: 'c', type: 'modify-delete' }] },
    {},
  ),
  plainRow(
    'a conflict before the last head',
    'content',
    ['merge', '--no-edit', 'u2', 'u3', 'u'],
    { rev: ['u2', 'u3', 'u'] },
    2,
    { code: 'OCTOPUS_MERGE_FAILED', head: 'u3', reason: 'conflict-before-last-head' },
    {},
  ),
  plainRow(
    'the octopus strategy over one head',
    'content',
    ['merge', '--no-edit', '-s', 'octopus', 'u'],
    { rev: 'u', strategy: 'octopus' },
    2,
    { code: 'MERGE_STRATEGY_FAILED', strategy: 'octopus' },
    {},
  ),
  plainRow(
    'a two-head merge',
    'content',
    ['merge', '--no-edit', 'u'],
    { rev: 'u' },
    1,
    CONTENT_VERDICT,
    undefined,
  ),
];

const BASE_FILES: Readonly<Record<string, string>> = {
  c: 'c1\nc2\nc3\n',
  m: '1\n2\n3\n',
  keep: 'keep\n',
  bin: 'b\0x\n',
};

const writeFiles = (dir: string, files: Readonly<Record<string, string>>): void => {
  for (const [name, content] of Object.entries(files)) writeFileSync(path.join(dir, name), content);
};

const commitAll = (dir: string, name: string): void => {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', name);
};

const THEIR_CHANGE: Readonly<Record<Shape, (dir: string) => void>> = {
  content: (dir) => writeFiles(dir, { c: 'c1\ntheirs\nc3\n' }),
  'two-files': (dir) => writeFiles(dir, { c: 'c1\ntheirs\nc3\n', m: 'T\n2\n3\n' }),
  binary: (dir) => writeFiles(dir, { bin: 'b\0theirs\n' }),
  rename: (dir) => {
    git(dir, 'mv', 'c', 'c2');
    writeFiles(dir, { c2: 'c1\nc2\nc3\ntheirs-added\n' });
  },
  moddel: (dir) => {
    git(dir, 'rm', '-q', 'c');
  },
};

const OUR_CHANGE: Readonly<Record<Shape, Readonly<Record<string, string>>>> = {
  content: { c: 'c1\nours\nc3\n' },
  'two-files': { c: 'c1\nours\nc3\n', m: 'O\n2\n3\n' },
  binary: { bin: 'b\0ours\n' },
  rename: { c: 'c1\nours\nc3\n' },
  moddel: { c: 'c1\nours\nc3\n' },
};

/** base; u2, u and u3 off it; main off it too, left checked out. */
const seedLabelHistory = (dir: string, shape: Shape, style: Style): void => {
  runGit(['init', '-q', '-b', 'main', dir]);
  writeFiles(dir, BASE_FILES);
  commitAll(dir, 'base');
  const branchOff = (name: string, change: () => void): void => {
    git(dir, 'checkout', '-q', '-b', name, 'main');
    change();
    commitAll(dir, name);
    git(dir, 'checkout', '-q', 'main');
  };
  branchOff('u2', () => writeFiles(dir, { o2: 'o2\n' }));
  branchOff('u', () => THEIR_CHANGE[shape](dir));
  branchOff('u3', () => writeFiles(dir, { c: 'c1\nc2\nc3-u3\n' }));
  writeFiles(dir, OUR_CHANGE[shape]);
  commitAll(dir, 'main');
  if (style !== 'merge') git(dir, 'config', 'merge.conflictStyle', style);
};

const distinctCounts = (labels: Readonly<Record<string, ReadonlyArray<string>>>) =>
  Object.fromEntries(Object.entries(labels).map(([name, list]) => [name, list.length]));

const observed = (dir: string) => {
  const { files, ...rest } = stopState(dir);
  const named = withMergeFileLabelsNamed(files);
  return {
    ...rest,
    files: named.files,
    labels: named.labels,
    flagged: git(dir, 'ls-files', '-s', '-v'),
  };
};

describe.skipIf(!GIT_AVAILABLE)(
  'merge interop — git-merge-one-file labels',
  { timeout: 60_000 },
  () => {
    const pairs: PeerPair[] = [];

    afterEach(async () => {
      await Promise.all(pairs.splice(0).map((p) => p.dispose()));
    });

    const tsgitRuns = async (dir: string, row: LabelRow): Promise<unknown> => {
      const repo = await openRepository({ cwd: dir });
      try {
        return await repo.merge.run({ ...row.run, author: IDENTITY, committer: IDENTITY });
      } catch (error) {
        return (error as TsgitError).data;
      } finally {
        await repo.dispose();
      }
    };

    describe.each(LABEL_ROWS)('Given $title', (row) => {
      describe('When both tools merge it', () => {
        it('Then every file, index line and state file agrees, and the labels have git shape', async () => {
          // Arrange
          const pair = await makePeerPair('merge-file-labels');
          pairs.push(pair);
          seedLabelHistory(pair.peer, row.shape, row.style);
          await cp(pair.peer, pair.ours, { recursive: true });
          const sut = tsgitRuns;

          // Act
          const gitRun = tryRunGitWithExit(['-C', pair.peer, ...row.gitArgs], { env: COMMIT_ENV });
          const result = await sut(pair.ours, row);

          // Assert
          expect(gitRun.exitCode).toBe(row.exitCode);
          expect(result).toMatchObject(row.verdict);
          if (row.labelled === undefined) {
            expect(mergeFileLabelsOf(stopState(pair.ours).files)).toEqual([]);
            expect(mergeFileLabelsOf(stopState(pair.peer).files)).toEqual([]);
            expect(stopState(pair.ours)).toEqual(stopState(pair.peer));
            return;
          }
          const { labels: oursLabels, ...oursRest } = observed(pair.ours);
          const { labels: peerLabels, ...peerRest } = observed(pair.peer);
          expect(oursRest).toEqual(peerRest);
          expect(distinctCounts(oursLabels)).toEqual(row.labelled);
          expect(distinctCounts(peerLabels)).toEqual(row.labelled);
          for (const list of [...Object.values(oursLabels), ...Object.values(peerLabels)]) {
            expect(new Set(list).size).toBe(list.length);
          }
        });
      });
    });
  },
);

type AddShape = 'plain' | 'two' | 'empty-blob' | 'empty-ours' | 'binary' | 'first-head';

const EMPTY_BLOB = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';
const ADD_THEIRS: Readonly<Record<AddShape, Readonly<Record<string, string>>>> = {
  plain: { aa: 'x\ntheirs\n' },
  two: { aa: 'x\ntheirs\n' },
  'empty-blob': { aa: 'x\ntheirs\n' },
  'empty-ours': { aa: 'x\ntheirs\n' },
  binary: { aa: 'b\0theirs\n' },
  'first-head': { c: 'c1\ntheirs\nc3\n' },
};
const ADD_OURS: Readonly<Record<AddShape, Readonly<Record<string, string>>>> = {
  plain: { aa: 'x\nours\n' },
  two: { m: 'm\n' },
  'empty-blob': { aa: 'x\nours\n' },
  'empty-ours': { aa: '' },
  binary: { aa: 'b\0ours\n' },
  'first-head': { aa: 'ours\n' },
};
const ADD_U2: Readonly<Record<AddShape, Readonly<Record<string, string>>>> = {
  plain: { o2: 'o2\n' },
  two: { o2: 'o2\n', aa: 'u2\n' },
  'empty-blob': { o2: 'o2\n' },
  'empty-ours': { o2: 'o2\n' },
  binary: { o2: 'o2\n' },
  'first-head': { o2: 'o2\n', aa: 'u2\n' },
};

/** base; u2 and u off it; main off it too, left checked out. */
const seedAddAdd = (dir: string, shape: AddShape, style: Style): void => {
  runGit(['init', '-q', '-b', 'main', dir]);
  const emptyFile = shape === 'empty-blob' ? { e: '' } : {};
  writeFiles(dir, { c: 'c1\nc2\nc3\n', keep: 'keep\n', ...emptyFile });
  commitAll(dir, 'base');
  const branchOff = (name: string, files: Readonly<Record<string, string>>): void => {
    git(dir, 'checkout', '-q', '-b', name, 'main');
    writeFiles(dir, files);
    commitAll(dir, name);
    git(dir, 'checkout', '-q', 'main');
  };
  branchOff('u2', ADD_U2[shape]);
  branchOff('u', ADD_THEIRS[shape]);
  writeFiles(dir, ADD_OURS[shape]);
  commitAll(dir, 'main');
  if (style !== 'merge') git(dir, 'config', 'merge.conflictStyle', style);
};

interface AddRow {
  readonly title: string;
  readonly shape: AddShape;
  readonly style: Style;
  readonly via: 'octopus' | 'resolve';
  readonly exitCode: number;
  readonly verdict: Readonly<Record<string, unknown>>;
  /** Labels the conflicted `aa` holds; `0` when git leaves our bytes unmarked. */
  readonly labelled: number;
  readonly emptyBlobAbsent: boolean;
  /** The command run after the stop, in both tools. */
  readonly afterStop?: 'commit' | 'abort';
}

const ADD_ADD_VERDICT = { kind: 'conflict', conflicts: [{ path: 'aa', type: 'add-add' }] };
const addRow = (title: string, shape: AddShape, extra: Partial<AddRow> = {}): AddRow => ({
  title,
  shape,
  style: 'merge',
  via: 'octopus',
  exitCode: 1,
  verdict: ADD_ADD_VERDICT,
  labelled: 0,
  emptyBlobAbsent: true,
  ...extra,
});

const ADD_ROWS: ReadonlyArray<AddRow> = [
  addRow('an add/add with no empty blob in the store', 'plain'),
  addRow('the same under diff3', 'plain', { style: 'diff3' }),
  addRow('a file added by two of three heads', 'two'),
  addRow('a commit after the stop', 'plain', {
    afterStop: 'commit',
    verdict: { code: 'MERGE_HAS_CONFLICTS', count: 1, paths: ['aa'] },
  }),
  addRow('the resolve strategy', 'plain', { via: 'resolve' }),
  addRow('an add/add with the empty blob in the store', 'empty-blob', {
    labelled: 2,
    emptyBlobAbsent: false,
  }),
  addRow('the same under diff3 with the empty blob', 'empty-blob', {
    style: 'diff3',
    labelled: 3,
    emptyBlobAbsent: false,
  }),
  addRow('the resolve strategy with the empty blob', 'empty-blob', {
    via: 'resolve',
    labelled: 2,
    emptyBlobAbsent: false,
  }),
  addRow('our side an empty file', 'empty-ours', { labelled: 0, emptyBlobAbsent: false }),
  addRow('binary on both sides', 'binary'),
  addRow('the first head conflicting', 'first-head', {
    exitCode: 2,
    verdict: { code: 'OCTOPUS_MERGE_FAILED', head: 'u2', reason: 'conflict-before-last-head' },
  }),
  addRow('an abort after the stop', 'empty-blob', {
    afterStop: 'abort',
    labelled: 2,
    emptyBlobAbsent: false,
  }),
];

describe.skipIf(!GIT_AVAILABLE)(
  'merge interop — an add/add git-merge-one-file cannot merge',
  { timeout: 60_000 },
  () => {
    const pairs: PeerPair[] = [];

    afterEach(async () => {
      await Promise.all(pairs.splice(0).map((p) => p.dispose()));
    });

    const merged = async (dir: string, row: AddRow): Promise<unknown> => {
      const repo = await openRepository({ cwd: dir });
      try {
        const run =
          row.via === 'octopus' ? { rev: ['u2', 'u'] } : { rev: 'u', strategy: 'resolve' };
        return await repo.merge.run({ ...run, author: IDENTITY, committer: IDENTITY });
      } catch (error) {
        return (error as TsgitError).data;
      } finally {
        await repo.dispose();
      }
    };

    const followed = async (dir: string, row: AddRow): Promise<unknown> => {
      const repo = await openRepository({ cwd: dir });
      try {
        if (row.afterStop === 'abort') return await repo.merge.abort();
        return await repo.commit({ message: 'x', author: IDENTITY, committer: IDENTITY });
      } catch (error) {
        return (error as TsgitError).data;
      } finally {
        await repo.dispose();
      }
    };

    const runBoth = async (pair: PeerPair, row: AddRow) => {
      const args =
        row.via === 'octopus'
          ? ['merge', '--no-edit', 'u2', 'u']
          : ['merge', '--no-edit', '-s', 'resolve', 'u'];
      const gitRun = tryRunGitWithExit(['-C', pair.peer, ...args], { env: COMMIT_ENV });
      const result = await merged(pair.ours, row);
      return { gitRun, result };
    };

    describe.each(ADD_ROWS)('Given $title', (row) => {
      describe('When both tools merge it', () => {
        it('Then every file, index line and state file agrees, with our bytes kept where git keeps them', async () => {
          // Arrange
          const pair = await makePeerPair('merge-add-add');
          pairs.push(pair);
          seedAddAdd(pair.peer, row.shape, row.style);
          await cp(pair.peer, pair.ours, { recursive: true });
          if (row.emptyBlobAbsent) {
            for (const dir of [pair.ours, pair.peer]) {
              expect(
                tryRunGitWithExit(['-C', dir, 'cat-file', '-e', EMPTY_BLOB]).exitCode,
              ).not.toBe(0);
            }
          }
          const sut = runBoth;

          // Act
          const { gitRun, result } = await sut(pair, row);

          // Assert
          expect(gitRun.exitCode).toBe(row.afterStop === undefined ? row.exitCode : 1);
          if (row.afterStop === undefined) expect(result).toMatchObject(row.verdict);
          const { labels: oursLabels, ...oursRest } = observed(pair.ours);
          const { labels: peerLabels, ...peerRest } = observed(pair.peer);
          expect(oursRest).toEqual(peerRest);
          expect(distinctCounts(oursLabels).aa ?? 0).toBe(row.labelled);
          expect(distinctCounts(peerLabels).aa ?? 0).toBe(row.labelled);
          if (row.exitCode === 1 && row.labelled === 0 && row.shape === 'plain') {
            expect(stopState(pair.ours).files.aa).toBe('plain x\nours\n');
          }
        });
      });

      if (row.afterStop !== undefined) {
        describe('When both tools then run the follow-up command', () => {
          it('Then both refuse or restore alike', async () => {
            // Arrange
            const pair = await makePeerPair('merge-add-add');
            pairs.push(pair);
            seedAddAdd(pair.peer, row.shape, row.style);
            await cp(pair.peer, pair.ours, { recursive: true });
            await runBoth(pair, row);
            const sut = followed;

            // Act
            const gitArgs =
              row.afterStop === 'abort' ? ['merge', '--abort'] : ['commit', '-q', '-m', 'x'];
            const gitRun = tryRunGitWithExit(['-C', pair.peer, ...gitArgs], { env: COMMIT_ENV });
            const result = await sut(pair.ours, row);

            // Assert
            expect(gitRun.exitCode).toBe(row.afterStop === 'abort' ? 0 : 128);
            if (row.afterStop === 'commit') expect(result).toMatchObject(row.verdict);
            expect(stopState(pair.ours)).toEqual(stopState(pair.peer));
            expect(git(pair.ours, 'rev-parse', 'HEAD')).toBe(git(pair.peer, 'rev-parse', 'HEAD'));
          });
        });
      }
    });
  },
);
