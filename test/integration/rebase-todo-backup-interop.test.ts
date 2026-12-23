/**
 * Cross-tool interop — the interactive todo backup. git writes `git-rebase-todo.backup` once,
 * at the start of the run, from the todo it generated (one `pick` per commit, oldest first,
 * patch-identical commits left out), whatever the editor did to the todo afterwards. Every row
 * replays the same history in a git repository and a tsgit repository, drives both to the same
 * stop, and compares the backup's bytes, with the rest of the rebase-merge directory where the
 * two todos can agree.
 *
 * @proves
 *   surface:        rebase, rebase.continue
 *   bucket:         cross-tool-interop
 *   unique:         the interactive todo backup holds git's generated pick list on every stop and survives every resume
 *   interopSurface: rebaseMerge
 */

import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { openRepository } from '../../src/index.node.js';
import {
  findObjectWithPrefix,
  GIT_AVAILABLE,
  packTinyBlobs,
  runGit,
  runGitEnv,
  tryRunGitWithExit,
} from './interop-helpers.js';
import { readDirBytes } from './rebase-hook-log.js';

const ROW_TIMEOUT = 60_000;
const EPOCH = 1_700_000_000;
const BACKUP = 'git-rebase-todo.backup';
const DATED_ENV = {
  ...runGitEnv(),
  GIT_AUTHOR_NAME: 'A',
  GIT_AUTHOR_EMAIL: 'a@x',
  GIT_COMMITTER_NAME: 'A',
  GIT_COMMITTER_EMAIL: 'a@x',
  GIT_AUTHOR_DATE: `${EPOCH} +0000`,
  GIT_COMMITTER_DATE: `${EPOCH} +0000`,
  GIT_EDITOR: 'true',
};

let root: string;

const dated = (dir: string, ...args: ReadonlyArray<string>): string =>
  runGit(['-C', dir, ...args], { env: DATED_ENV });

const commitFile = (dir: string, file: string, content: string, message: string): void => {
  writeFileSync(path.join(dir, file), content);
  dated(dir, 'add', file);
  dated(dir, 'commit', '-q', '-m', message);
};

const initWithBase = (dir: string): void => {
  runGit(['init', '-q', '-b', 'main', dir], { env: DATED_ENV });
  dated(dir, 'config', 'user.name', 'A');
  dated(dir, 'config', 'user.email', 'a@x');
  commitFile(dir, 'a', '1\n2\n3\n', 'base');
};

const addOtherSide = (dir: string): void => {
  dated(dir, 'checkout', '-q', '-b', 'other');
  writeFileSync(path.join(dir, 'x'), 'x\n');
  writeFileSync(path.join(dir, 'w'), 'w\n');
  dated(dir, 'add', 'x', 'w');
  dated(dir, 'commit', '-q', '-m', 'ox');
  dated(dir, 'checkout', '-q', '-b', 'withO', 'main');
};

/** main: base adds a. other: ox adds x and w. withO: o-y adds y, o-x adds x (empty on other), o-z adds z. */
const setUpS = (dir: string): void => {
  initWithBase(dir);
  addOtherSide(dir);
  for (const file of ['y', 'x', 'z']) commitFile(dir, file, `${file}\n`, `o-${file}`);
};

/** As S, but withO is o-y, o-f (adds f), o-unf (removes f), with an untracked f left in the worktree. */
const setUpR = (dir: string): void => {
  initWithBase(dir);
  addOtherSide(dir);
  commitFile(dir, 'y', 'y\n', 'o-y');
  commitFile(dir, 'f', 'f\n', 'o-f');
  dated(dir, 'rm', '-q', 'f');
  dated(dir, 'commit', '-q', '-m', 'o-unf');
  writeFileSync(path.join(dir, 'f'), 'untracked\n');
};

/** As R, with an empty o-empty between o-y and o-f. */
const setUpRE = (dir: string): void => {
  initWithBase(dir);
  addOtherSide(dir);
  commitFile(dir, 'y', 'y\n', 'o-y');
  dated(dir, 'commit', '-q', '--allow-empty', '-m', 'o-empty');
  commitFile(dir, 'f', 'f\n', 'o-f');
  dated(dir, 'rm', '-q', 'f');
  dated(dir, 'commit', '-q', '-m', 'o-unf');
  writeFileSync(path.join(dir, 'f'), 'untracked\n');
};

const GITLINK_ID = 'c'.repeat(40);

/** withO is o-y, o-empty, o-z, with a gitlink staged that the rebase pre-flight ignores but the first pick refuses. */
const setUpG = (dir: string): void => {
  initWithBase(dir);
  addOtherSide(dir);
  commitFile(dir, 'y', 'y\n', 'o-y');
  dated(dir, 'commit', '-q', '--allow-empty', '-m', 'o-empty');
  commitFile(dir, 'z', 'z\n', 'o-z');
  dated(dir, 'update-index', '--add', '--cacheinfo', `160000,${GITLINK_ID},sub`);
};

/** As S's base, other gains oa and ob; withO is o-y, o-empty, then o-c1 and o-c2, which each conflict with other. */
const setUpF = (dir: string): void => {
  initWithBase(dir);
  dated(dir, 'checkout', '-q', '-b', 'other');
  commitFile(dir, 'a', 'U\n2\n3\n', 'oa');
  commitFile(dir, 'a', 'U\n2\nV\n', 'ob');
  dated(dir, 'checkout', '-q', '-b', 'withO', 'main');
  commitFile(dir, 'y', 'y\n', 'o-y');
  dated(dir, 'commit', '-q', '--allow-empty', '-m', 'o-empty');
  commitFile(dir, 'a', 'W\n2\n3\n', 'o-c1');
  commitFile(dir, 'a', 'W\n2\nZ\n', 'o-c2');
};

/** As S, then other gains oq and oa; withO gains o-q (patch-identical to oq), o-empty, fixup! o-y and o-conf (conflicts with oa). */
const setUpA = (dir: string): void => {
  setUpS(dir);
  dated(dir, 'checkout', '-q', 'other');
  commitFile(dir, 'q', 'q\n', 'oq');
  commitFile(dir, 'a', 'U\n2\n3\n', 'oa');
  dated(dir, 'checkout', '-q', 'withO');
  commitFile(dir, 'q', 'q\n', 'o-q');
  dated(dir, 'commit', '-q', '--allow-empty', '-m', 'o-empty');
  commitFile(dir, 'v', 'v\n', 'fixup! o-y');
  commitFile(dir, 'a', 'W\n2\n3\n', 'o-conf');
};

/** As S, then withO gains o-empty and o-conf; other gains oa, which o-conf conflicts with. */
const setUpE = (dir: string): void => {
  setUpS(dir);
  commitFile(dir, 'a', 'W\n2\n3\n', 'o-conf');
  dated(dir, 'commit', '-q', '--allow-empty', '-m', 'o-empty');
  dated(dir, 'checkout', '-q', 'other');
  commitFile(dir, 'a', 'U\n2\n3\n', 'oa');
  dated(dir, 'checkout', '-q', 'withO');
};

type TodoVerb = 'pick' | 'reword' | 'edit' | 'squash' | 'fixup' | 'drop';
/** `[verb, index into git's generated list]`: the editor changes verbs and order only. */
type Plan = ReadonlyArray<readonly [TodoVerb, number]>;

const EMPTY_MARK = ' # empty';
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

interface GeneratedLine {
  readonly oid: string;
  readonly subject: string;
  /** git's generator marks a commit whose tree equals its first parent's (the empty tree for a root). */
  readonly empty: boolean;
}

const generatedLine = (dir: string, line: string): GeneratedLine => {
  const [oid = '', parent = '', tree = '', ...subject] = line.split(' ');
  const parentTree =
    parent === '' ? EMPTY_TREE : dated(dir, 'rev-parse', `${parent}^{tree}`).trim();
  return { oid, subject: subject.join(' '), empty: tree === parentTree };
};

const generatedLines = (dir: string, upstream: string): ReadonlyArray<GeneratedLine> =>
  dated(
    dir,
    'log',
    '--reverse',
    '--right-only',
    '--cherry-pick',
    '--no-merges',
    '--format=%H %P %T %s',
    `${upstream}...withO`,
  )
    .trim()
    .split('\n')
    .map((line) => generatedLine(dir, line));

const todoFrom = (lines: ReadonlyArray<GeneratedLine>, plan: Plan): string =>
  plan
    .map(([verb, index]) => {
      const line = lines[index] as GeneratedLine;
      return `${verb} ${line.oid} # ${line.subject}${line.empty ? EMPTY_MARK : ''}\n`;
    })
    .join('');

const interactiveFrom = (lines: ReadonlyArray<GeneratedLine>, plan: Plan) =>
  plan.map(([action, index]) => {
    const { oid, subject } = lines[index] as GeneratedLine;
    return action === 'reword' ? { action, oid, message: subject } : { action, oid };
  });

const startGit = (dir: string, upstream: string, plan: Plan) => {
  const todoFile = `${dir}.todo`;
  writeFileSync(todoFile, todoFrom(generatedLines(dir, upstream), plan));
  return tryRunGitWithExit(
    ['-C', dir, '-c', `sequence.editor=cp ${todoFile}`, 'rebase', '-i', upstream],
    { env: DATED_ENV },
  );
};

const backupOf = (dir: string): string =>
  readFileSync(path.join(dir, '.git', 'rebase-merge', BACKUP), 'utf8');

const openAtEpoch = async (dir: string) => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(EPOCH * 1000);
  return openRepository({ cwd: dir });
};

const freshDir = (): string => path.join(root, `git-${Math.random().toString(36).slice(2)}`);

const twin = async (setUpDir: (dir: string) => void) => {
  const theirs = freshDir();
  const ours = `${theirs}-ts`;
  setUpDir(theirs);
  setUpDir(ours);
  return { theirs, ours, repo: await openAtEpoch(ours) };
};

const startTsgit = (
  { ours, repo }: Awaited<ReturnType<typeof twin>>,
  upstream: string,
  plan: Plan,
) =>
  repo.rebase.run({ upstream, interactive: interactiveFrom(generatedLines(ours, upstream), plan) });

beforeAll(() => {
  if (!GIT_AVAILABLE) return;
  root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tsgit-interop-todo-backup-')));
});

afterAll(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

afterEach(() => {
  vi.useRealTimers();
});

const PACKED_FOR_EIGHT = 16_384;

const headerLengths = (dir: string): ReadonlyArray<number> => {
  const found = /^# Rebase ([0-9a-f]+)\.\.([0-9a-f]+) onto ([0-9a-f]+) /m.exec(backupOf(dir));
  return (found ?? []).slice(1).map((id) => id.length);
};

/** A loose blob sharing 4 digits with `other`, in both repositories. */
const addRivalOfUpstream = (dirs: ReadonlyArray<string>): void => {
  const [first = ''] = dirs;
  const prefix = dated(first, 'rev-parse', 'other').slice(0, 4);
  const rival = findObjectWithPrefix(prefix, (counter) => ({
    type: 'blob',
    body: `rival ${counter}\n`,
  }));
  for (const dir of dirs) {
    const id = runGit(['-C', dir, 'hash-object', '-w', '--stdin'], { input: rival.body }).trim();
    expect(id.slice(0, 4)).toBe(prefix);
    expect(dated(dir, 'cat-file', '-t', id).trim()).toBe('blob');
  }
};

const HEADER_STATES: ReadonlyArray<{
  readonly state: string;
  readonly arrange: (dirs: ReadonlyArray<string>) => void;
  readonly lengths: ReadonlyArray<number>;
}> = [
  {
    state: 'core.abbrev=12',
    arrange: (dirs) => {
      for (const dir of dirs) dated(dir, 'config', 'core.abbrev', '12');
    },
    lengths: [12, 12, 12],
  },
  {
    state: 'core.abbrev=no',
    arrange: (dirs) => {
      for (const dir of dirs) dated(dir, 'config', 'core.abbrev', 'no');
    },
    lengths: [40, 40, 40],
  },
  {
    state: 'core.abbrev=4 and a loose object sharing 4 digits with the upstream',
    arrange: (dirs) => {
      for (const dir of dirs) dated(dir, 'config', 'core.abbrev', '4');
      addRivalOfUpstream(dirs);
    },
    lengths: [5, 4, 5],
  },
  {
    state: 'core.abbrev unset and 16384 packed objects',
    arrange: (dirs) => {
      for (const dir of dirs) packTinyBlobs(dir, PACKED_FOR_EIGHT);
    },
    lengths: [8, 8, 8],
  },
];

/** `twin`, arranged before the clock is faked: the rival search is bounded by the real one. */
const arrangedTwin = async (arrange: (dirs: ReadonlyArray<string>) => void) => {
  const theirs = freshDir();
  const ours = `${theirs}-ts`;
  setUpE(theirs);
  setUpE(ours);
  for (const dir of [theirs, ours]) dated(dir, 'config', 'commit.gpgsign', 'false');
  arrange([theirs, ours]);
  return { theirs, ours, repo: await openAtEpoch(ours) };
};

const STOP_ROWS: ReadonlyArray<{ readonly label: string; readonly plan: Plan }> = [
  {
    label: 'a reword of the empty pick',
    plan: [
      ['pick', 0],
      ['reword', 1],
      ['pick', 2],
    ],
  },
  {
    label: 'an edit of the empty pick',
    plan: [
      ['pick', 0],
      ['edit', 1],
      ['pick', 2],
    ],
  },
  {
    label: 'a dropped first pick',
    plan: [
      ['drop', 0],
      ['pick', 1],
      ['pick', 2],
    ],
  },
  {
    label: 'an edit of the first pick',
    plan: [
      ['edit', 0],
      ['pick', 1],
      ['pick', 2],
    ],
  },
  {
    label: 'the reorder o-x, o-z, o-y',
    plan: [
      ['pick', 1],
      ['pick', 2],
      ['pick', 0],
    ],
  },
];

describe.skipIf(!GIT_AVAILABLE)('rebase interactive todo backup interop', () => {
  describe.each(STOP_ROWS)('Given S and $label', ({ plan }) => {
    describe('When both tools start the rebase', () => {
      it(
        'Then the rebase-merge directory and the backup match git byte for byte',
        async () => {
          // Arrange
          const fixture = await twin(setUpS);
          const sut = startTsgit;

          // Act
          startGit(fixture.theirs, 'other', plan);
          await sut(fixture, 'other', plan);

          // Assert
          expect(readDirBytes(fixture.ours, 'rebase-merge')).toEqual(
            readDirBytes(fixture.theirs, 'rebase-merge'),
          );
          expect(backupOf(fixture.ours)).toBe(backupOf(fixture.theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(['reword', 'edit', 'squash', 'fixup', 'drop'] as const)(
    'Given S stopped at an edit of o-y and %s on o-x',
    (verb) => {
      describe('When both tools start the rebase', () => {
        it(
          'Then the backup matches git byte for byte',
          async () => {
            // Arrange
            const fixture = await twin(setUpS);
            const plan: Plan = [
              ['edit', 0],
              [verb, 1],
              ['pick', 2],
            ];
            const sut = startTsgit;

            // Act
            startGit(fixture.theirs, 'other', plan);
            await sut(fixture, 'other', plan);

            // Assert
            expect(backupOf(fixture.ours)).toBe(backupOf(fixture.theirs));
          },
          ROW_TIMEOUT,
        );
      });
    },
  );

  describe('Given R whose o-f is refused by an untracked f', () => {
    describe('When both tools start reword o-y', () => {
      it(
        'Then git exits 1, tsgit refuses with the untracked f, and the backup matches byte for byte',
        async () => {
          // Arrange
          const fixture = await twin(setUpR);
          const plan: Plan = [
            ['reword', 0],
            ['pick', 1],
            ['pick', 2],
          ];
          const sut = startTsgit;

          // Act
          const git = startGit(fixture.theirs, 'other', plan);
          const attempt = sut(fixture, 'other', plan);

          // Assert
          await expect(attempt).rejects.toMatchObject({
            data: { code: 'WORKING_TREE_DIRTY', untracked: ['f'] },
          });
          expect(git.exitCode).toBe(1);
          expect(backupOf(fixture.ours)).toBe(backupOf(fixture.theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given S whose upstream-only tree object is missing from both repositories', () => {
    describe('When both tools start an edit of o-y', () => {
      it(
        'Then git exits 128, tsgit refuses with the missing tree, and neither moves HEAD or writes state',
        async () => {
          // Arrange
          const fixture = await twin(setUpS);
          const plan: Plan = [
            ['edit', 0],
            ['pick', 1],
            ['pick', 2],
          ];
          const interactive = interactiveFrom(generatedLines(fixture.ours, 'other'), plan);
          const tree = dated(fixture.ours, 'rev-parse', 'other^{tree}').trim();
          for (const dir of [fixture.theirs, fixture.ours]) {
            rmSync(path.join(dir, '.git', 'objects', tree.slice(0, 2), tree.slice(2)), {
              force: true,
            });
          }
          const sut = fixture.repo.rebase;

          // Act
          const git = tryRunGitWithExit(
            ['-C', fixture.theirs, '-c', 'sequence.editor=true', 'rebase', '-i', 'other'],
            { env: DATED_ENV },
          );
          const attempt = sut.run({ upstream: 'other', interactive });

          // Assert
          await expect(attempt).rejects.toMatchObject({ data: { code: 'OBJECT_NOT_FOUND' } });
          expect(git.exitCode).toBe(128);
          for (const dir of [fixture.theirs, fixture.ours]) {
            expect(readFileSync(path.join(dir, '.git', 'HEAD'), 'utf8')).toBe(
              'ref: refs/heads/withO\n',
            );
            expect(existsSync(path.join(dir, '.git', 'rebase-merge'))).toBe(false);
            expect(existsSync(path.join(dir, '.git', 'ORIG_HEAD'))).toBe(false);
          }
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given RE rebased with --rebase-merges, where o-f is refused by an untracked f', () => {
    describe('When both tools start the rebase and then abort it', () => {
      it(
        'Then the rebase-merge directory matches git, label refs are listed for deletion, and abort leaves no rewritten ref',
        async () => {
          // Arrange
          const fixture = await twin(setUpRE);
          const sut = fixture.repo.rebase;

          // Act
          const git = tryRunGitWithExit(
            ['-C', fixture.theirs, 'rebase', '--rebase-merges', 'other'],
            { env: DATED_ENV },
          );
          const attempt = sut.run({ upstream: 'other', rebaseMerges: true });
          await expect(attempt).rejects.toMatchObject({
            data: { code: 'WORKING_TREE_DIRTY', untracked: ['f'] },
          });
          const stopped = {
            ours: readDirBytes(fixture.ours, 'rebase-merge'),
            theirs: readDirBytes(fixture.theirs, 'rebase-merge'),
          };
          tryRunGitWithExit(['-C', fixture.theirs, 'rebase', '--abort'], { env: DATED_ENV });
          await sut.abort();

          // Assert
          expect(git.exitCode).toBe(1);
          expect(stopped.ours['refs-to-delete']).toBe('refs/rewritten/onto\n');
          expect(stopped.ours).toEqual(stopped.theirs);
          for (const dir of [fixture.theirs, fixture.ours]) {
            expect(dated(dir, 'for-each-ref', 'refs/rewritten')).toBe('');
          }
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    {
      label: 'RE whose o-f is refused by an untracked f',
      setUpDir: setUpRE,
      refusal: { code: 'WORKING_TREE_DIRTY', untracked: ['f'] },
    },
    {
      label: 'G whose first pick is refused by a staged gitlink',
      setUpDir: setUpG,
      refusal: { code: 'WORKING_TREE_DIRTY', localChanges: ['sub'] },
    },
  ])('Given $label, with the empty o-empty in the todo', ({ setUpDir, refusal }) => {
    describe('When both tools start a flat rebase', () => {
      it(
        'Then the rebase-merge directory matches git and the empty mark appears once in the todo files',
        async () => {
          // Arrange
          const fixture = await twin(setUpDir);
          const sut = fixture.repo.rebase;

          // Act
          const git = tryRunGitWithExit(['-C', fixture.theirs, 'rebase', 'other'], {
            env: DATED_ENV,
          });
          const attempt = sut.run({ upstream: 'other' });

          // Assert
          await expect(attempt).rejects.toMatchObject({ data: refusal });
          expect(git.exitCode).toBe(1);
          const ours = readDirBytes(fixture.ours, 'rebase-merge');
          expect(ours).toEqual(readDirBytes(fixture.theirs, 'rebase-merge'));
          const todoFiles = `${ours['done'] ?? ''}${ours['git-rebase-todo'] ?? ''}`;
          expect(todoFiles.match(/# o-empty # empty\n/g)).toHaveLength(1);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given git stopped a flat rebase of F at o-c1 after the empty o-empty in both twins', () => {
    describe('When each tool continues to the conflict at o-c2', () => {
      it(
        'Then the rebase-merge directories match and the empty mark appears once',
        async () => {
          // Arrange
          const fixture = await twin(setUpF);
          for (const dir of [fixture.theirs, fixture.ours]) {
            tryRunGitWithExit(['-C', dir, 'rebase', 'other'], { env: DATED_ENV });
            writeFileSync(path.join(dir, 'a'), 'R\n2\nV\n');
            dated(dir, 'add', 'a');
          }
          const sut = fixture.repo.rebase.continue.bind(fixture.repo.rebase);

          // Act
          const git = tryRunGitWithExit(['-C', fixture.theirs, 'rebase', '--continue'], {
            env: DATED_ENV,
          });
          const result = await sut();

          // Assert
          expect(git.exitCode).toBe(1);
          expect(result.kind).toBe('conflict');
          const ours = readDirBytes(fixture.ours, 'rebase-merge');
          expect(ours).toEqual(readDirBytes(fixture.theirs, 'rebase-merge'));
          expect((ours['done'] ?? '').match(/# o-empty # empty\n/g)).toHaveLength(1);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given S rebased interactively onto main, where every pick fast-forwards', () => {
    describe('When both tools start with an edit of o-x', () => {
      it(
        'Then the backup matches git byte for byte',
        async () => {
          // Arrange
          const fixture = await twin(setUpS);
          const plan: Plan = [
            ['pick', 0],
            ['edit', 1],
            ['pick', 2],
          ];
          const sut = startTsgit;

          // Act
          startGit(fixture.theirs, 'main', plan);
          await sut(fixture, 'main', plan);

          // Assert
          expect(backupOf(fixture.ours)).toBe(backupOf(fixture.theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given git stopped S at an edit of o-y', () => {
    describe('When tsgit continues to the next stop', () => {
      it(
        'Then the backup is unchanged byte for byte',
        async () => {
          // Arrange
          const dir = freshDir();
          setUpS(dir);
          const repo = await openAtEpoch(dir);
          startGit(dir, 'other', [
            ['edit', 0],
            ['pick', 1],
            ['edit', 2],
          ]);
          const before = backupOf(dir);
          const sut = repo.rebase.continue.bind(repo.rebase);

          // Act
          const result = await sut();

          // Assert
          expect(result.kind).toBe('empty');
          expect(backupOf(dir)).toBe(before);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given tsgit stopped S at an edit of o-y', () => {
    describe('When git continues to the next stop', () => {
      it(
        'Then the backup is unchanged byte for byte',
        async () => {
          // Arrange
          const fixture = await twin(setUpS);
          const plan: Plan = [
            ['edit', 0],
            ['pick', 1],
            ['edit', 2],
          ];
          await startTsgit(fixture, 'other', plan);
          const before = backupOf(fixture.ours);
          const sut = tryRunGitWithExit;

          // Act
          const result = sut(['-C', fixture.ours, 'rebase', '--continue'], { env: DATED_ENV });

          // Assert
          expect(result.exitCode).toBe(1);
          expect(backupOf(fixture.ours)).toBe(before);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given A stopped at an edit of o-y', () => {
    describe('When both tools start the rebase', () => {
      it(
        'Then the backup lists six picks with o-q absent and the mark on o-empty, the directory matching git',
        async () => {
          // Arrange
          const fixture = await twin(setUpA);
          const plan: Plan = [
            ['edit', 0],
            ['pick', 1],
            ['pick', 2],
            ['pick', 3],
            ['pick', 4],
            ['pick', 5],
          ];
          const sut = startTsgit;

          // Act
          startGit(fixture.theirs, 'other', plan);
          await sut(fixture, 'other', plan);

          // Assert
          expect(backupOf(fixture.ours)).toContain(' # o-empty # empty\n');
          expect(backupOf(fixture.ours)).toContain('(6 commands)');
          expect(readDirBytes(fixture.ours, 'rebase-merge')).toEqual(
            readDirBytes(fixture.theirs, 'rebase-merge'),
          );
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given A and pick o-y, drop o-x, pick o-z, o-empty, fixup! o-y and o-conf', () => {
    describe('When both tools run to the conflict at o-conf', () => {
      it(
        'Then the directory and the backup match git byte for byte',
        async () => {
          // Arrange
          const fixture = await twin(setUpA);
          const plan: Plan = [
            ['pick', 0],
            ['drop', 1],
            ['pick', 2],
            ['pick', 3],
            ['pick', 4],
            ['pick', 5],
          ];
          const sut = startTsgit;

          // Act
          startGit(fixture.theirs, 'other', plan);
          const result = await sut(fixture, 'other', plan);

          // Assert
          expect(result.kind).toBe('conflict');
          expect(readDirBytes(fixture.ours, 'rebase-merge')).toEqual(
            readDirBytes(fixture.theirs, 'rebase-merge'),
          );
          expect(backupOf(fixture.ours)).toBe(backupOf(fixture.theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each([
    { label: 'flat', rebaseMerges: false, flags: [] as ReadonlyArray<string> },
    { label: '--rebase-merges', rebaseMerges: true, flags: ['--rebase-merges'] },
  ])('Given E rebased $label onto other', ({ rebaseMerges, flags }) => {
    describe('When both tools run to the conflict at o-conf', () => {
      it(
        'Then done, the live todo and the backup match git byte for byte',
        async () => {
          // Arrange
          const fixture = await twin(setUpE);
          const sut = fixture.repo.rebase.run.bind(fixture.repo.rebase);

          // Act
          tryRunGitWithExit(['-C', fixture.theirs, 'rebase', ...flags, 'other'], {
            env: DATED_ENV,
          });
          const result = await sut({ upstream: 'other', rebaseMerges });

          // Assert
          const [ours, theirs] = [fixture.ours, fixture.theirs].map((dir) =>
            readDirBytes(dir, 'rebase-merge'),
          );
          expect(result.kind).toBe('conflict');
          expect(ours?.['done']).toBe(theirs?.['done']);
          expect(ours?.['git-rebase-todo']).toBe(theirs?.['git-rebase-todo']);
          expect(ours?.[BACKUP]).toBe(theirs?.[BACKUP]);
          expect(ours?.[BACKUP]).toContain(' # o-empty # empty\n');
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given A started by tsgit with every line a pick, stopping empty at o-x', () => {
    describe('When git continues to the conflict at o-conf', () => {
      it(
        'Then the backup matches the git-started twin before and after the continue',
        async () => {
          // Arrange
          const fixture = await twin(setUpA);
          const plan: Plan = [0, 1, 2, 3, 4, 5].map((i) => ['pick', i] as const);
          const sut = (dir: string) =>
            tryRunGitWithExit(['-C', dir, 'rebase', '--continue'], { env: DATED_ENV });

          // Act
          startGit(fixture.theirs, 'other', plan);
          await startTsgit(fixture, 'other', plan);
          const before = [backupOf(fixture.ours), backupOf(fixture.theirs)];
          sut(fixture.theirs);
          sut(fixture.ours);

          // Assert
          expect(before[0]).toBe(before[1]);
          expect(backupOf(fixture.ours)).toBe(backupOf(fixture.theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given git stopped E at an edit of o-y in both twins', () => {
    describe('When each tool continues to the empty pick of o-x', () => {
      it(
        'Then the directory matches git byte for byte with the mark once',
        async () => {
          // Arrange
          const fixture = await twin(setUpE);
          const plan: Plan = [
            ['edit', 0],
            ['pick', 1],
            ['pick', 2],
            ['pick', 3],
            ['pick', 4],
          ];
          startGit(fixture.theirs, 'other', plan);
          startGit(fixture.ours, 'other', plan);
          const sut = fixture.repo.rebase.continue.bind(fixture.repo.rebase);

          // Act
          tryRunGitWithExit(['-C', fixture.theirs, 'rebase', '--continue'], { env: DATED_ENV });
          await sut();

          // Assert
          expect(readDirBytes(fixture.ours, 'rebase-merge')).toEqual(
            readDirBytes(fixture.theirs, 'rebase-merge'),
          );
          expect(backupOf(fixture.ours).match(/# o-empty # empty/g)).toHaveLength(1);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given S stopped over a dropped o-y by each tool', () => {
    describe('When git edits the todo to drop o-z under missingCommitsCheck=error and continues', () => {
      it(
        'Then both twins give the same exit codes, dropped file and stderr',
        async () => {
          // Arrange
          const fixture = await twin(setUpS);
          const plan: Plan = [
            ['drop', 0],
            ['pick', 1],
            ['pick', 2],
          ];
          startGit(fixture.theirs, 'other', plan);
          await startTsgit(fixture, 'other', plan);
          const sut = (dir: string) => {
            const edited = `${dir}.edited`;
            writeFileSync(edited, '');
            const editTodo = tryRunGitWithExit(
              [
                '-C',
                dir,
                '-c',
                'rebase.missingCommitsCheck=error',
                '-c',
                `sequence.editor=cp ${edited}`,
                'rebase',
                '--edit-todo',
              ],
              { env: DATED_ENV },
            );
            const resumed = tryRunGitWithExit(['-C', dir, 'rebase', '--continue'], {
              env: DATED_ENV,
            });
            return { editTodo, resumed, dropped: readDirBytes(dir, 'rebase-merge')['dropped'] };
          };

          // Act
          const theirs = sut(fixture.theirs);
          const ours = sut(fixture.ours);

          // Assert
          expect(ours.editTodo.exitCode).toBe(theirs.editTodo.exitCode);
          expect(ours.resumed.exitCode).toBe(theirs.resumed.exitCode);
          expect(ours.dropped).toBe(theirs.dropped);
          expect(ours.editTodo.stderr.replaceAll(fixture.ours, '<dir>')).toBe(
            theirs.editTodo.stderr.replaceAll(fixture.theirs, '<dir>'),
          );
          expect(ours.resumed.stderr.replaceAll(fixture.ours, '<dir>')).toBe(
            theirs.resumed.stderr.replaceAll(fixture.theirs, '<dir>'),
          );
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.each(HEADER_STATES)('Given a conflicting topic with $state', ({ arrange, lengths }) => {
    describe('When both tools start a plain rebase', () => {
      it(
        `Then the backup names its range with ${lengths.join(', ')} characters, as git`,
        async () => {
          // Arrange
          const fixture = await arrangedTwin(arrange);
          const sut = fixture.repo.rebase;

          // Act
          tryRunGitWithExit(['-C', fixture.theirs, 'rebase', 'other'], { env: DATED_ENV });
          await sut.run({ upstream: 'other' });

          // Assert
          expect(headerLengths(fixture.theirs)).toEqual(lengths);
          expect(backupOf(fixture.ours)).toBe(backupOf(fixture.theirs));
        },
        ROW_TIMEOUT,
      );
    });

    describe('When both tools start an interactive rebase', () => {
      it(
        `Then the backup names its range with ${lengths.join(', ')} characters, as git`,
        async () => {
          // Arrange
          const fixture = await arrangedTwin(arrange);
          const plan: Plan = [0, 1, 2, 3, 4].map((index) => ['pick', index] as const);
          const sut = startTsgit;

          // Act
          startGit(fixture.theirs, 'other', plan);
          await sut(fixture, 'other', plan);

          // Assert
          expect(headerLengths(fixture.theirs)).toEqual(lengths);
          expect(backupOf(fixture.ours)).toBe(backupOf(fixture.theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });
});
