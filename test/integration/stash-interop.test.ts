/**
 * Cross-tool interop — `stash` porcelain. Drives `repo.stash.{push,apply}`
 * through the `openRepository` facade and the same flow via canonical
 * `git stash` on a peer repo seeded identically, then asserts the results
 * agree. The W/I/U *commits* embed a committer timestamp (so their OIDs are not
 * comparable), but the stashed *trees* are content-addressed — equal tree OIDs
 * across the two repos prove the stash captured byte-identical state. Real
 * `git` reads tsgit's `refs/stash`, which also proves the on-disk stack is
 * git-faithful.
 *
 * @proves
 *   surface:        stash
 *   bucket:         cross-tool-interop
 *   unique:         stash push/apply index+tree state matches canonical git stash
 *   interopSurface: stash
 */
import { existsSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { EolNotice } from '../../src/domain/eol/crlf-conversion.js';
import { TsgitError } from '../../src/domain/error.js';
import { errorDataCode } from '../../src/domain/error-data-code.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import {
  type EolRepoOptions,
  enc,
  looseObjectIds,
  reconstructSafecrlfLine,
  setEolConfig,
} from './eol-interop-fixtures.js';
import {
  GIT_AVAILABLE,
  git,
  initBothRepos,
  lsStage,
  makePeerPair,
  type PeerPair,
  runGit,
  runGitBytes,
  tryRunGit,
  tryRunGitWithExit,
} from './interop-helpers.js';
import {
  buildTwins,
  DELETED,
  EDITED,
  onDisk,
  POSIX,
  stagesOf,
  stashTheSide,
  type TwinRuns,
  twinState,
  withRest,
} from './merge-twin-fixtures.js';
import {
  buildHistory,
  COMMIT_ENV,
  commitOn,
  indexIdentity,
  indexState,
  KEEP,
  listing,
  MERGE_FAMILY_ROWS,
  OK,
  type Outcome,
  outcomeOfGitStderr,
  regular,
  staleEntries,
  touchedAt,
} from './occupant-displacement-fixtures.js';
import { type AbortRow, STASH_PUSH_ROWS, type Variant } from './stopped-state-fixtures.js';
import { STASH_PUSH_PINS } from './stopped-state-pins.js';

const GIT_FAILURE_EXIT = 128;
/** `stash push` reports a failed save (`Cannot save the current worktree state`) with 1, not a die. */
const GIT_SAVE_REFUSED_EXIT = 1;

const AUTHOR = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
} as const;

const writeBoth = async (pair: PeerPair, rel: string, content: string): Promise<void> => {
  const parent = path.dirname(rel);
  for (const dir of [pair.peer, pair.ours]) {
    if (parent !== '.') await mkdir(path.join(dir, parent), { recursive: true });
    await writeFile(path.join(dir, rel), content);
  }
};

const readBoth = async (pair: PeerPair, rel: string): Promise<{ peer: string; ours: string }> => ({
  peer: await readFile(path.join(pair.peer, rel), 'utf8'),
  ours: await readFile(path.join(pair.ours, rel), 'utf8'),
});

describe.skipIf(!GIT_AVAILABLE)('stash porcelain interop', () => {
  let pair: PeerPair;
  let repo: Repository;

  beforeEach(async () => {
    pair = await makePeerPair('stash');
    runGit(['init', '-q', '-b', 'main', pair.peer]);
    git(pair.peer, 'config', 'user.name', 'Ada');
    git(pair.peer, 'config', 'user.email', 'ada@example.com');
    repo = await openRepository({ cwd: pair.ours });
    await repo.init();
  });

  afterEach(async () => {
    await repo.dispose();
    await pair.dispose();
  });

  const seed = async (): Promise<void> => {
    await writeBoth(pair, 'a.txt', 'line1\n');
    git(pair.peer, 'add', 'a.txt');
    git(pair.peer, 'commit', '-q', '-m', 'seed');
    await repo.add(['a.txt']);
    await repo.commit({ message: 'seed', author: AUTHOR });
  };

  describe('Given an identical unstaged change in both repos', () => {
    describe('When stash push runs in each', () => {
      it('Then the stashed trees match and both working trees reset to HEAD', async () => {
        // Arrange
        await seed();
        await writeBoth(pair, 'a.txt', 'line1\nline2\n');

        // Act
        git(pair.peer, 'stash');
        const saved = await repo.stash.push();

        // Assert — stash saved on both
        expect(saved.kind).toBe('saved');
        // Working trees reset to the committed content.
        const after = await readBoth(pair, 'a.txt');
        expect(after.ours).toBe('line1\n');
        expect(after.peer).toBe('line1\n');
        // The stashed working-tree (W) and index (I) trees are byte-identical.
        expect(git(pair.ours, 'rev-parse', 'stash@{0}^{tree}')).toBe(
          git(pair.peer, 'rev-parse', 'stash@{0}^{tree}'),
        );
        expect(git(pair.ours, 'rev-parse', 'stash@{0}^2^{tree}')).toBe(
          git(pair.peer, 'rev-parse', 'stash@{0}^2^{tree}'),
        );
        // The post-push index reads back identically.
        expect(lsStage(pair.ours)).toBe(lsStage(pair.peer));
        // One stack entry on each side.
        expect(git(pair.ours, 'stash', 'list').trim().split('\n')).toHaveLength(1);
      });
    });
  });

  describe('Given a stash applied back onto a clean tree', () => {
    describe('When stash apply runs in each', () => {
      it('Then the change is restored identically', async () => {
        // Arrange
        await seed();
        await writeBoth(pair, 'a.txt', 'line1\nline2\n');
        git(pair.peer, 'stash');
        await repo.stash.push();

        // Act
        git(pair.peer, 'stash', 'apply');
        const applied = await repo.stash.apply();

        // Assert
        expect(applied.kind).toBe('applied');
        const after = await readBoth(pair, 'a.txt');
        expect(after.ours).toBe('line1\nline2\n');
        expect(after.peer).toBe('line1\nline2\n');
      });
    });
  });

  describe('Given an unborn branch with a staged change', () => {
    describe('When stash push runs in each', () => {
      it('Then both refuse', async () => {
        // Arrange
        await writeBoth(pair, 'a.txt', 'x\n');
        git(pair.peer, 'add', 'a.txt');
        await repo.add(['a.txt']);

        // Act — canonical git refuses on the unborn branch.
        const peerResult = tryRunGit(['-C', pair.peer, 'stash']);

        // Assert
        expect(peerResult.ok).toBe(false);
        let oursCode: string | undefined;
        await repo.stash.push().catch((err: TsgitError) => {
          oursCode = err.data.code;
        });
        expect(oursCode).toBe('NO_INITIAL_COMMIT');
      });
    });
  });

  describe.each([
    { flag: 'no option', pushArgs: ['stash'], input: {} },
    { flag: '-u', pushArgs: ['stash', '-u'], input: { includeUntracked: true } },
    {
      flag: '--keep-index',
      pushArgs: ['stash', '--keep-index'],
      input: { keepIndex: true },
    },
  ])(
    'Given intent-to-add entries over present files and a tracked edit',
    ({ flag, pushArgs, input }) => {
      describe(`When stash push runs in each with ${flag}`, () => {
        it('Then both refuse on the first entry in index order and write no stash', async () => {
          // Arrange
          await seed();
          await writeBoth(pair, 'z', 'z\n');
          await writeBoth(pair, 'b', 'b\n');
          await writeBoth(pair, 'a.txt', 'line1\nedited\n');
          for (const dir of [pair.peer, pair.ours]) git(dir, 'add', '-N', 'z', 'b');

          // Act
          const peerResult = tryRunGitWithExit(['-C', pair.peer, ...pushArgs]);
          const error = await repo.stash.push(input).then(
            () => undefined,
            (e: unknown) => e as TsgitError,
          );

          // Assert
          expect(peerResult.exitCode).toBe(GIT_SAVE_REFUSED_EXIT);
          expect(peerResult.stderr).toContain("error: Entry 'b' not uptodate. Cannot merge.\n");
          expect(error?.data).toEqual({
            code: 'WORKING_TREE_DIRTY',
            localChanges: ['b'],
            untracked: [],
          });
          expect(lsStage(pair.ours)).toEqual(lsStage(pair.peer));
          expect(git(pair.ours, 'status', '--porcelain')).toEqual(
            git(pair.peer, 'status', '--porcelain'),
          );
          for (const dir of [pair.peer, pair.ours]) {
            expect(tryRunGit(['-C', dir, 'rev-parse', '--verify', '-q', 'refs/stash']).ok).toBe(
              false,
            );
            expect(await readFile(path.join(dir, 'a.txt'), 'utf8')).toBe('line1\nedited\n');
          }
        });
      });
    },
  );

  describe('Given a dirty working file on the stashed path', () => {
    describe('When stash apply runs in each', () => {
      it('Then both refuse to overwrite the local change', async () => {
        // Arrange
        await seed();
        await writeBoth(pair, 'a.txt', 'line1\nstashed\n');
        git(pair.peer, 'stash');
        await repo.stash.push();
        await writeBoth(pair, 'a.txt', 'line1\nlocal edit\n');

        // Act — canonical git refuses ("local changes would be overwritten").
        const peerResult = tryRunGit(['-C', pair.peer, 'stash', 'apply']);

        // Assert
        expect(peerResult.ok).toBe(false);
        let oursCode: string | undefined;
        await repo.stash.apply().catch((err: TsgitError) => {
          oursCode = err.data.code;
        });
        expect(oursCode).toBe('STASH_APPLY_WOULD_OVERWRITE');
      });
    });
  });

  describe('Given an untracked DANGLING symlink squats a stashed untracked path', () => {
    describe('When stash pop runs in each', () => {
      it('Then both leave it, report the path as not restored and keep the stash — matching git exactly', async () => {
        // Arrange
        await seed();
        await writeFile(path.join(pair.peer, 'u.txt'), 'untracked\n');
        await writeFile(path.join(pair.ours, 'u.txt'), 'untracked\n');
        git(pair.peer, 'stash', 'push', '-u', '-m', 'untracked test');
        await repo.stash.push({ includeUntracked: true });
        await symlink('/nonexistent/dangling-stash-target', path.join(pair.peer, 'u.txt'));
        await symlink('/nonexistent/dangling-stash-target', path.join(pair.ours, 'u.txt'));

        // Act — canonical git refuses ("<path> already exists, no checkout").
        const peerResult = tryRunGit(['-C', pair.peer, 'stash', 'pop']);

        // Assert
        expect(peerResult.ok).toBe(false);
        let oursData: TsgitError['data'] | undefined;
        await repo.stash.pop().catch((err: TsgitError) => {
          oursData = err.data;
        });
        expect(oursData).toEqual({ code: 'STASH_UNTRACKED_NOT_RESTORED', existing: ['u.txt'] });
        expect(
          peerResult.stderr.endsWith(
            'u.txt already exists, no checkout\nerror: could not restore untracked files from stash\n',
          ),
        ).toBe(true);
        // The stash is kept on both — a failed pop never drops its entry.
        expect(tryRunGit(['-C', pair.peer, 'stash', 'list']).stdout).not.toBe('');
        expect((await repo.stash.list()).entries).toHaveLength(1);
      });
    });
  });

  describe('line-ending conversion', () => {
    const LF_SEED = 'a\nb\nc\n';

    const seedLf = async (config: EolRepoOptions): Promise<void> => {
      await writeBoth(pair, 'a.txt', LF_SEED);
      git(pair.peer, 'add', 'a.txt');
      git(pair.peer, 'commit', '-q', '-m', 'seed');
      await repo.add(['a.txt']);
      await repo.commit({ message: 'seed', author: AUTHOR });
      setEolConfig(pair.peer, config);
      setEolConfig(pair.ours, config);
    };

    const stashedBlob = (dir: string, spec: string): string =>
      enc(runGitBytes(['-C', dir, 'cat-file', 'blob', spec]));

    const looseBlobIds = (dir: string): ReadonlyArray<string> =>
      looseObjectIds(dir).filter((id) => git(dir, 'cat-file', '-t', id).trim() === 'blob');

    /** Commit ids embed timestamps, so a commit is compared by its tree and parent count. */
    const looseShape = (dir: string): ReadonlyArray<string> =>
      looseObjectIds(dir)
        .map((id) => {
          const type = git(dir, 'cat-file', '-t', id).trim();
          if (type !== 'commit') return `${type} ${id}`;
          const headers = git(dir, 'cat-file', '-p', id).split('\n');
          const tree = headers.find((line) => line.startsWith('tree '));
          const parents = headers.filter((line) => line.startsWith('parent ')).length;
          return `commit ${tree} parents=${parents}`;
        })
        .sort();

    describe('Given core.autocrlf true and a CRLF worktree of an LF-tracked file', () => {
      describe('When stash push runs in each', () => {
        it('Then the stashed blob is LF and the W trees match', async () => {
          // Arrange
          await seedLf({ autoCrlf: 'true' });
          await writeBoth(pair, 'a.txt', 'a\r\nb\r\nc\r\nd\r\n');

          // Act
          git(pair.peer, 'stash');
          await repo.stash.push();

          // Assert
          expect(stashedBlob(pair.ours, 'stash@{0}:a.txt')).toBe('aNbNcNdN');
          expect(stashedBlob(pair.peer, 'stash@{0}:a.txt')).toBe('aNbNcNdN');
          expect(git(pair.ours, 'rev-parse', 'stash@{0}^{tree}')).toBe(
            git(pair.peer, 'rev-parse', 'stash@{0}^{tree}'),
          );
        });
      });
    });

    describe('Given a CRLF blob in the index, text=auto and a CRLF edit', () => {
      describe('When stash push runs in each', () => {
        it('Then the stashed blob keeps CRLF and the W trees match', async () => {
          // Arrange
          await writeBoth(pair, 'a.txt', 'a\r\nb\r\n');
          git(pair.peer, 'add', 'a.txt');
          git(pair.peer, 'commit', '-q', '-m', 'seed');
          await repo.add(['a.txt']);
          await repo.commit({ message: 'seed', author: AUTHOR });
          await writeBoth(pair, '.gitattributes', '* text=auto\n');
          await writeBoth(pair, 'a.txt', 'a\r\nb\r\nc\r\n');

          // Act
          git(pair.peer, 'stash');
          await repo.stash.push();

          // Assert
          expect(stashedBlob(pair.peer, 'stash@{0}:a.txt')).toBe('aRNbRNcRN');
          expect(stashedBlob(pair.ours, 'stash@{0}:a.txt')).toBe('aRNbRNcRN');
          expect(git(pair.ours, 'rev-parse', 'stash@{0}^{tree}')).toBe(
            git(pair.peer, 'rev-parse', 'stash@{0}^{tree}'),
          );
        });
      });
    });

    describe('Given core.autocrlf true and core.safecrlf true with an LF edit', () => {
      describe('When stash push runs in each', () => {
        it('Then both refuse, leave the same loose blobs, no stash ref and an untouched worktree', async () => {
          // Arrange
          await seedLf({ autoCrlf: 'true', safeCrlf: 'true' });
          await writeBoth(pair, 'a.txt', 'a\nb\nc\nd\n');

          // Act
          const peerResult = tryRunGitWithExit(['-C', pair.peer, 'stash']);
          const error = await repo.stash.push().then(
            () => undefined,
            (e: unknown) => e as TsgitError,
          );

          // Assert
          expect(peerResult.exitCode).toBe(GIT_SAVE_REFUSED_EXIT);
          expect(error?.data).toEqual({
            code: 'EOL_ROUND_TRIP_UNSAFE',
            path: 'a.txt',
            loss: 'lf-to-crlf',
            crlf: 0,
            loneLf: 4,
          });
          expect(peerResult.stderr).toContain(
            reconstructSafecrlfLine({ path: 'a.txt', loss: 'lf-to-crlf' }, 'fatal'),
          );
          expect(looseBlobIds(pair.ours)).toEqual(looseBlobIds(pair.peer));
          for (const dir of [pair.peer, pair.ours]) {
            expect(tryRunGit(['-C', dir, 'rev-parse', '--verify', '-q', 'refs/stash']).ok).toBe(
              false,
            );
            expect(await readFile(path.join(dir, 'a.txt'), 'utf8')).toBe('a\nb\nc\nd\n');
          }
        });
      });
    });

    describe.each([
      {
        title: 'a lossy tracked edit',
        pushArgs: ['stash'],
        input: {},
        exit: GIT_SAVE_REFUSED_EXIT,
        files: { 'a.txt': 'a\nb\nc\nd\n' },
      },
      {
        title: 'a lossy tracked edit and an untracked file under -u',
        pushArgs: ['stash', 'push', '-u'],
        input: { includeUntracked: true },
        exit: GIT_FAILURE_EXIT,
        files: { 'a.txt': 'a\nb\nc\nd\n', 'u.txt': 'u\r\n' },
      },
      {
        title: 'a lossy untracked file with a clean tracked tree under -u',
        pushArgs: ['stash', 'push', '-u'],
        input: { includeUntracked: true },
        exit: GIT_FAILURE_EXIT,
        files: { 'u.txt': 'u\n' },
      },
    ])('Given core.safecrlf true and $title', ({ pushArgs, input, exit, files }) => {
      describe('When stash push refuses in each', () => {
        it('Then both leave the same loose objects by type, tree and parent count', async () => {
          // Arrange
          await seedLf({ autoCrlf: 'true', safeCrlf: 'true' });
          for (const [name, content] of Object.entries(files)) {
            await writeBoth(pair, name, content);
          }
          const peerBefore = looseShape(pair.peer);
          const oursBefore = looseShape(pair.ours);

          // Act
          const peerResult = tryRunGitWithExit(['-C', pair.peer, ...pushArgs]);
          const error = await repo.stash.push(input).then(
            () => undefined,
            (e: unknown) => e as TsgitError,
          );

          // Assert
          expect(peerResult.exitCode).toBe(exit);
          expect(error?.data.code).toBe('EOL_ROUND_TRIP_UNSAFE');
          const peerWritten = looseShape(pair.peer).filter((o) => !peerBefore.includes(o));
          const oursWritten = looseShape(pair.ours).filter((o) => !oursBefore.includes(o));
          expect(peerWritten.some((o) => o.startsWith('commit '))).toBe(true);
          expect(oursWritten).toEqual(peerWritten);
        });
      });
    });

    describe('Given [filter "u"] required = foo and only an untracked file to hash', () => {
      describe('When stash push -u runs in each', () => {
        it('Then both refuse the malformed boolean after writing the same index commit', async () => {
          // Arrange
          git(pair.peer, 'commit', '-q', '--allow-empty', '-m', 'seed');
          await repo.commit({ message: 'seed', author: AUTHOR, allowEmpty: true });
          for (const dir of [pair.peer, pair.ours]) git(dir, 'config', 'filter.u.required', 'foo');
          await writeBoth(pair, 'n.txt', 'n\n');
          const peerBefore = looseShape(pair.peer);
          const oursBefore = looseShape(pair.ours);

          // Act
          const peerResult = tryRunGitWithExit(['-C', pair.peer, 'stash', 'push', '-u']);
          const error = await repo.stash.push({ includeUntracked: true }).then(
            () => undefined,
            (e: unknown) => e as TsgitError,
          );

          // Assert
          expect(peerResult.exitCode).toBe(GIT_FAILURE_EXIT);
          expect(peerResult.stderr).toContain(
            "bad boolean config value 'foo' for 'filter.u.required'",
          );
          expect(error?.data).toMatchObject({
            code: 'CONFIG_BAD_BOOLEAN_VALUE',
            key: 'filter.u.required',
            value: 'foo',
          });
          const peerWritten = looseShape(pair.peer).filter((o) => !peerBefore.includes(o));
          const oursWritten = looseShape(pair.ours).filter((o) => !oursBefore.includes(o));
          expect(peerWritten).toEqual([
            'commit tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904 parents=1',
          ]);
          expect(oursWritten).toEqual(peerWritten);
        });
      });
    });

    describe('Given core.autocrlf true and the default core.safecrlf with an LF edit', () => {
      describe('When stash push runs in each', () => {
        it('Then both save with the one warning and the W trees match', async () => {
          // Arrange
          await seedLf({ autoCrlf: 'true' });
          await writeBoth(pair, 'a.txt', 'a\nb\nc\nd\n');

          // Act
          const peerResult = tryRunGitWithExit(['-C', pair.peer, 'stash']);
          const saved = await repo.stash.push();

          // Assert
          expect(peerResult.exitCode).toBe(0);
          if (saved.kind !== 'saved') throw new Error('expected saved');
          expect(saved.eolNotices).toHaveLength(1);
          const notice = saved.eolNotices[0] as EolNotice;
          expect(peerResult.stderr).toContain(reconstructSafecrlfLine(notice, 'warning'));
          expect(git(pair.ours, 'rev-parse', 'stash@{0}^{tree}')).toBe(
            git(pair.peer, 'rev-parse', 'stash@{0}^{tree}'),
          );
        });
      });
    });

    describe('Given core.autocrlf true, an untracked file and a tracked LF edit', () => {
      describe('When stash push -u runs in each', () => {
        it('Then the untracked blob, the U tree and the warning order match', async () => {
          // Arrange
          await seedLf({ autoCrlf: 'true' });
          await writeBoth(pair, 'a.txt', 'a\nb\nc\nd\n');
          await writeBoth(pair, 'zz.txt', 'u\n');
          await writeBoth(pair, 'crlf.txt', 'u1\r\nu2\r\n');

          // Act
          const peerResult = tryRunGitWithExit(['-C', pair.peer, 'stash', 'push', '-u']);
          const saved = await repo.stash.push({ includeUntracked: true });

          // Assert
          if (saved.kind !== 'saved') throw new Error('expected saved');
          const oursOrder = saved.eolNotices.map((n) => reconstructSafecrlfLine(n, 'warning'));
          const peerOrder = peerResult.stderr
            .split('\n')
            .filter((line) => line.startsWith('warning: in the working copy'));
          expect(oursOrder).toEqual(peerOrder);
          expect(stashedBlob(pair.ours, 'stash@{0}^3:crlf.txt')).toBe('u1Nu2N');
          expect(git(pair.ours, 'rev-parse', 'stash@{0}^3^{tree}')).toBe(
            git(pair.peer, 'rev-parse', 'stash@{0}^3^{tree}'),
          );
        });
      });
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)(
  'stash apply and pop interop — occupant where the stash writes',
  { timeout: 60_000 },
  () => {
    let pair: PeerPair;
    let repo: Repository | undefined;

    beforeEach(async () => {
      pair = await makePeerPair('stash-occupant');
      initBothRepos(pair.peer, pair.ours);
      repo = undefined;
    });

    afterEach(async () => {
      await repo?.dispose();
      await pair.dispose();
    });

    /** The stash holds `t`'s change over `main`; the work tree is back on `main` before the occupant lands. */
    const stashTargetChange = (dir: string): void => {
      runGit(['-C', dir, 'read-tree', '-u', '--reset', 't']);
      runGit(['-C', dir, 'stash', 'push', '-q']);
    };

    const pathsOf = (outcome: Outcome): Outcome => ({
      refused: outcome.refused,
      localChanges: [],
      untracked: [...outcome.localChanges, ...outcome.untracked].sort(),
    });

    const runTsgitStash = async (
      target: Repository,
      command: 'stash apply' | 'stash pop',
    ): Promise<Outcome> => {
      try {
        await (command === 'stash apply' ? target.stash.apply() : target.stash.pop());
        return OK;
      } catch (err) {
        if (!(err instanceof TsgitError)) throw err;
        const { data } = err;
        if (data.code !== 'STASH_APPLY_WOULD_OVERWRITE') {
          return { refused: true, crash: data.code, localChanges: [], untracked: [] };
        }
        return { refused: true, localChanges: [], untracked: [...data.paths].sort() };
      }
    };

    describe.each(['stash apply', 'stash pop'] as const)('Given %s', (command) => {
      describe.each(MERGE_FAMILY_ROWS.filter((row) => row.commands.includes(command)))(
        'and the $id occupant',
        (row) => {
          describe('When both tools run it', () => {
            it('Then the outcome, work tree and index match git', async () => {
              // Arrange
              for (const dir of [pair.peer, pair.ours]) {
                buildHistory(dir, row.due, row.tracked);
                stashTargetChange(dir);
                row.occupant(dir);
              }
              repo = await openRepository({ cwd: pair.ours });

              // Act
              const gitRun = tryRunGitWithExit(['-C', pair.peer, ...command.split(' ')]);
              const expected = gitRun.exitCode === 0 ? OK : outcomeOfGitStderr(gitRun.stderr);
              const result = await runTsgitStash(repo, command);

              // Assert
              expect(gitRun.exitCode).toBe(row.git.refused ? GIT_FAILURE_EXIT : 0);
              expect(pathsOf(expected)).toEqual(pathsOf(row.git));
              expect(result).toEqual(pathsOf(expected));
              expect(listing(pair.ours)).toEqual(listing(pair.peer));
              expect(indexState(pair.ours)).toEqual(indexState(pair.peer));
            });
          });
        },
      );
    });
  },
);

/** `HEAD` holds the target, the index the current state: the A.3 variants of the stash snapshot. */
const stashSides = (variant: Variant, row: AbortRow) => {
  const sides: Record<Variant, { head: AbortRow['tracked']; staged: AbortRow['tracked'] }> = {
    same: { head: row.tracked, staged: row.tracked },
    'reset-updates': { head: row.tracked, staged: row.due },
    'reset-adds': { head: row.tracked, staged: [] },
    'reset-deletes': { head: [], staged: row.due },
  };
  return sides[variant];
};

const buildStashState = (dir: string, variant: Variant, row: AbortRow): void => {
  const { head, staged } = stashSides(variant, row);
  const main = commitOn(dir, [KEEP, ...head]);
  runGit(['-C', dir, 'update-ref', 'refs/heads/main', main]);
  runGit(['-C', dir, 'reset', '-q', '--hard', 'main']);
  commitOn(dir, [KEEP, ...staged]);
  runGit(['-C', dir, 'checkout-index', '-f', '-a']);
};

const snapshotTrees = (dir: string): ReadonlyArray<unknown> =>
  ['stash@{0}', 'stash@{0}^2'].map((rev) => {
    const listed = tryRunGit(['-C', dir, 'ls-tree', '-r', rev]);
    return { ok: listed.ok, tree: listed.stdout };
  });

describe.skipIf(!GIT_AVAILABLE)(
  'stash push interop — the work-tree tree git snapshots',
  { timeout: 60_000 },
  () => {
    let pair: PeerPair;
    let repo: Repository | undefined;

    beforeEach(async () => {
      pair = await makePeerPair('stash-snapshot');
      initBothRepos(pair.peer, pair.ours);
      repo = undefined;
    });

    afterEach(async () => {
      await repo?.dispose();
      await pair.dispose();
    });

    const gitPushVerdict = (dir: string): string => {
      const run = tryRunGitWithExit(['-C', dir, 'stash', 'push']);
      if (run.exitCode === 0) return 'ok';
      const beyondSymlink =
        run.exitCode === GIT_FAILURE_EXIT && /beyond a symbolic link/.test(run.stderr);
      if (!beyondSymlink) throw new Error(`unexpected exit ${run.exitCode}: ${run.stderr}`);
      return 'beyond-symlink';
    };

    const tsgitPushVerdict = async (target: Repository): Promise<string> => {
      try {
        await target.stash.push();
        return 'ok';
      } catch (err) {
        if (!(err instanceof TsgitError)) throw err;
        return err.data.code === 'PATHSPEC_BEYOND_SYMLINK' ? 'beyond-symlink' : err.data.code;
      }
    };

    const buildConflictedMergeWithStash = (dir: string): void => {
      const base = commitOn(dir, [KEEP, regular('f', 'base\n'), regular('s', 's\n')]);
      const side = commitOn(dir, [KEEP, regular('f', 'side\n'), regular('s', 's\n')], base);
      const main = commitOn(dir, [KEEP, regular('f', 'main\n'), regular('s', 's\n')], base);
      runGit(['-C', dir, 'update-ref', 'refs/heads/main', main]);
      runGit(['-C', dir, 'update-ref', 'refs/heads/side', side]);
      runGit(['-C', dir, 'reset', '-q', '--hard', 'main']);
      writeFileSync(path.join(dir, 's'), 'stashed\n');
      runGit(['-C', dir, 'stash', 'push', '-q'], { env: COMMIT_ENV });
      tryRunGitWithExit(['-C', dir, 'merge', '-q', 'side'], { env: COMMIT_ENV });
      touchedAt('keep')(dir);
    };

    describe('Given a merge left conflicted on f, a stash and a stat-drifted clean entry', () => {
      describe('When git and tsgit stash apply', () => {
        it('Then both refresh the clean entry, rewrite the index and refuse on the unmerged path', async () => {
          // Arrange
          for (const dir of [pair.peer, pair.ours]) buildConflictedMergeWithStash(dir);
          repo = await openRepository({ cwd: pair.ours });
          const inodeOf = indexIdentity;
          const peerInode = inodeOf(pair.peer);
          const oursInode = inodeOf(pair.ours);

          // Act
          const gitRun = tryRunGitWithExit(['-C', pair.peer, 'stash', 'apply'], {
            env: COMMIT_ENV,
          });
          const refusal = await repo.stash.apply().catch((err: unknown) => err);

          // Assert
          const paths = (refusal as TsgitError).data as { code: string; paths: string[] };
          expect(paths).toMatchObject({ code: 'MERGE_HAS_CONFLICTS', count: 1, paths: ['f'] });
          expect(gitRun.exitCode).toBe(GIT_FAILURE_EXIT);
          expect(gitRun.stdout).toBe(paths.paths.map((p) => `${p}: needs merge\n`).join(''));
          expect(gitRun.stderr).toBe('error: could not write index\n');
          expect(staleEntries(pair.ours)).toEqual(staleEntries(pair.peer));
          expect(staleEntries(pair.ours)).not.toContain('keep');
          expect(inodeOf(pair.peer)).not.toBe(peerInode);
          expect(inodeOf(pair.ours)).not.toBe(oursInode);
          expect(lsStage(pair.ours)).toBe(lsStage(pair.peer));
        });
      });
    });

    describe.each(
      STASH_PUSH_ROWS.flatMap((row) => row.variants.map((variant) => ({ row, variant }))),
    )('Given $row.shape/$variant', ({ row, variant }) => {
      describe('When stash push runs in each', () => {
        it('Then the outcome, work tree, index and both snapshot trees match git', async () => {
          // Arrange
          for (const dir of [pair.peer, pair.ours]) {
            buildStashState(dir, variant, row);
            row.occupant(dir);
          }
          repo = await openRepository({ cwd: pair.ours });

          // Act
          const expected = gitPushVerdict(pair.peer);
          const result = await tsgitPushVerdict(repo);

          // Assert
          expect(expected).toBe(STASH_PUSH_PINS[`${row.shape}/${variant}`] ?? expected);
          expect(result).toBe(expected);
          expect(listing(pair.ours)).toEqual(listing(pair.peer));
          expect(indexState(pair.ours)).toEqual(indexState(pair.peer));
          expect(snapshotTrees(pair.ours)).toEqual(snapshotTrees(pair.peer));
        });
      });
    });
  },
);

const PLANTED_MARKERS = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD'] as const;
const MERGE_STATE_FILES = ['MERGE_HEAD', 'MERGE_MODE', 'MERGE_MSG'] as const;
const OPERATION_STATE_FILES = [
  ...PLANTED_MARKERS,
  'MERGE_MODE',
  'MERGE_MSG',
  'rebase-merge',
] as const;

interface PendingRow {
  readonly title: string;
  readonly build: (dir: string) => void;
  readonly kept: ReadonlyArray<(typeof OPERATION_STATE_FILES)[number]>;
}

const seedStashOfS = (dir: string): void => {
  const base = commitOn(dir, [KEEP, regular('f', 'base\n'), regular('s', 's\n')]);
  const side = commitOn(dir, [KEEP, regular('f', 'side\n'), regular('s', 's\n')], base);
  const main = commitOn(dir, [KEEP, regular('f', 'main\n'), regular('s', 's\n')], base);
  runGit(['-C', dir, 'update-ref', 'refs/heads/main', main]);
  runGit(['-C', dir, 'update-ref', 'refs/heads/side', side]);
  runGit([
    '-C',
    dir,
    'update-ref',
    'refs/heads/topic',
    commitOn(dir, [KEEP, regular('f', 'topic\n'), regular('s', 's\n')], base),
  ]);
  runGit(['-C', dir, 'reset', '-q', '--hard', 'main']);
  writeFileSync(path.join(dir, 's'), 'stashed\n');
  runGit(['-C', dir, 'stash', 'push', '-q'], { env: COMMIT_ENV });
};

const resolveF = (dir: string): void => {
  writeFileSync(path.join(dir, 'f'), 'resolved\n');
  runGit(['-C', dir, 'add', 'f']);
};

const plantMarker =
  (marker: (typeof PLANTED_MARKERS)[number]) =>
  (dir: string): void => {
    seedStashOfS(dir);
    const head = runGit(['-C', dir, 'rev-parse', 'HEAD']).trim();
    writeFileSync(path.join(dir, '.git', marker), `${head}\n`);
  };

const resolvedCherryPick = (dir: string): void => {
  seedStashOfS(dir);
  tryRunGitWithExit(['-C', dir, 'cherry-pick', 'side'], { env: COMMIT_ENV });
  resolveF(dir);
};

const stoppedRebase = (dir: string): void => {
  seedStashOfS(dir);
  runGit(['-C', dir, 'checkout', '-q', 'topic']);
  tryRunGitWithExit(['-C', dir, 'rebase', 'side'], { env: COMMIT_ENV });
  resolveF(dir);
};

const mergeNoCommit = (dir: string): void => {
  const base = commitOn(dir, [KEEP, regular('s', 's\n')]);
  const side = commitOn(dir, [KEEP, regular('f', 'side\n'), regular('s', 's\n')], base);
  runGit(['-C', dir, 'update-ref', 'refs/heads/main', base]);
  runGit(['-C', dir, 'update-ref', 'refs/heads/side', side]);
  runGit(['-C', dir, 'reset', '-q', '--hard', 'main']);
  writeFileSync(path.join(dir, 'keep'), 'stashed\n');
  runGit(['-C', dir, 'stash', 'push', '-q'], { env: COMMIT_ENV });
  runGit(['-C', dir, 'merge', '-q', '--no-commit', '--no-ff', 'side'], { env: COMMIT_ENV });
};

const PENDING_ROWS: ReadonlyArray<PendingRow> = [
  ...PLANTED_MARKERS.map((marker) => ({
    title: `planted ${marker}`,
    build: plantMarker(marker),
    kept: [marker],
  })),
  {
    title: 'a resolved cherry-pick',
    build: resolvedCherryPick,
    kept: ['CHERRY_PICK_HEAD', 'MERGE_MSG'],
  },
  {
    title: 'a stopped rebase',
    build: stoppedRebase,
    kept: ['REBASE_HEAD', 'MERGE_MSG', 'rebase-merge'],
  },
  {
    title: 'a merge --no-commit',
    build: mergeNoCommit,
    kept: ['MERGE_HEAD', 'MERGE_MODE', 'MERGE_MSG'],
  },
];

describe.skipIf(!GIT_AVAILABLE)(
  'stash apply interop — a pending operation stands',
  { timeout: 60_000 },
  () => {
    let pair: PeerPair;
    let repo: Repository | undefined;

    beforeEach(async () => {
      pair = await makePeerPair('stash-pending-operation');
      initBothRepos(pair.peer, pair.ours);
      repo = undefined;
    });

    afterEach(async () => {
      await repo?.dispose();
      await pair.dispose();
    });

    const keptStateFiles = (dir: string): string[] =>
      OPERATION_STATE_FILES.filter((name) => existsSync(path.join(dir, '.git', name)));

    const tsgitVerdict = async (target: Repository): Promise<string> => {
      try {
        return (await target.stash.apply()).kind;
      } catch (err) {
        if (!(err instanceof TsgitError)) throw err;
        return err.data.code;
      }
    };

    describe.each(PENDING_ROWS)('Given $title and a stashed edit', ({ build, kept }) => {
      describe('When git and tsgit stash apply', () => {
        it('Then both apply, keep every marker and leave the same work tree and index', async () => {
          // Arrange
          for (const dir of [pair.peer, pair.ours]) {
            build(dir);
            touchedAt('keep')(dir);
          }
          repo = await openRepository({ cwd: pair.ours });
          const inodeOf = indexIdentity;
          const peerInode = inodeOf(pair.peer);
          const oursInode = inodeOf(pair.ours);

          // Act
          const gitRun = tryRunGitWithExit(['-C', pair.peer, 'stash', 'apply'], {
            env: COMMIT_ENV,
          });
          const verdict = await tsgitVerdict(repo);

          // Assert
          expect(gitRun.exitCode).toBe(0);
          expect(keptStateFiles(pair.peer)).toEqual(kept);
          expect(verdict).toBe('applied');
          expect(keptStateFiles(pair.ours)).toEqual(keptStateFiles(pair.peer));
          expect(listing(pair.ours)).toEqual(listing(pair.peer));
          expect(indexState(pair.ours)).toEqual(indexState(pair.peer));
          expect(staleEntries(pair.ours)).toEqual(staleEntries(pair.peer));
          expect(inodeOf(pair.ours) !== oursInode).toBe(inodeOf(pair.peer) !== peerInode);
        });
      });
    });

    describe('Given a merge --no-commit and a stashed edit', () => {
      describe('When tsgit stash apply runs', () => {
        it('Then MERGE_HEAD, MERGE_MODE and MERGE_MSG stay', async () => {
          // Arrange
          mergeNoCommit(pair.ours);
          repo = await openRepository({ cwd: pair.ours });
          const sut = repo.stash.apply.bind(repo.stash);

          // Act
          await sut();

          // Assert
          const kept = MERGE_STATE_FILES.filter((name) =>
            existsSync(path.join(pair.ours, '.git', name)),
          );
          expect(kept).toEqual([...MERGE_STATE_FILES]);
        });
      });
    });
  },
);

const MISSING_BLOB_TREE: Readonly<Record<string, string>> = {
  'd/f': 'f\n',
  'd/g': 'g\n',
  'd/s/h': 'h\n',
  q: 'q\n',
  'e/y': 'y\n',
  z: 'z\n',
};

const setFile = (dir: string, rel: string, content: string): void => {
  mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  writeFileSync(path.join(dir, rel), content);
};

const stageFile = (dir: string, rel: string): void => {
  setFile(dir, rel, 'local\n');
  git(dir, 'add', rel);
};

const asPartialClone = (dir: string): void => {
  git(dir, 'config', 'remote.o.url', '/nonexistent/remote');
  git(dir, 'config', 'remote.o.promisor', 'true');
  git(dir, 'config', 'core.repositoryformatversion', '1');
  git(dir, 'config', 'extensions.partialClone', 'o');
};

const skipWorktree = (dir: string, rel: string): void => {
  git(dir, 'update-index', '--skip-worktree', rel);
};

interface MissingBlobRow {
  readonly title: string;
  readonly lost: string;
  readonly change: (dir: string) => void;
  readonly exit: 0 | 128;
}

const MISSING_BLOB_ROWS: ReadonlyArray<MissingBlobRow> = [
  {
    title: 'an edit beside the lost blob',
    lost: 'd/g',
    change: (dir) => setFile(dir, 'd/f', 'local\n'),
    exit: 128,
  },
  {
    title: 'an edit below the lost blob',
    lost: 'd/g',
    change: (dir) => setFile(dir, 'd/s/h', 'local\n'),
    exit: 128,
  },
  {
    title: 'an edit in the root, the blob lost there',
    lost: 'z',
    change: (dir) => setFile(dir, 'd/f', 'local\n'),
    exit: 128,
  },
  {
    title: 'a deletion beside the lost blob',
    lost: 'd/g',
    change: (dir) => rmSync(path.join(dir, 'd/f')),
    exit: 128,
  },
  {
    title: 'a staged edit beside the lost blob',
    lost: 'd/g',
    change: (dir) => stageFile(dir, 'd/f'),
    exit: 128,
  },
  {
    title: 'a staged edit, the blob lost in the root',
    lost: 'z',
    change: (dir) => stageFile(dir, 'd/f'),
    exit: 128,
  },
  {
    title: 'a staged addition beside the lost blob',
    lost: 'd/g',
    change: (dir) => stageFile(dir, 'd/n'),
    exit: 128,
  },
  {
    title: 'a staged removal beside the lost blob',
    lost: 'd/g',
    change: (dir) => git(dir, 'rm', '-q', 'd/f'),
    exit: 128,
  },
  {
    title: 'a removal from the index beside the lost blob',
    lost: 'd/g',
    change: (dir) => git(dir, 'rm', '-q', '--cached', 'd/f'),
    exit: 128,
  },
  {
    title: 'a staged mode change beside the lost blob',
    lost: 'd/g',
    change: (dir) => git(dir, 'update-index', '--chmod=+x', 'd/f'),
    exit: 128,
  },
  {
    title: 'a staged edit below the lost blob',
    lost: 'd/g',
    change: (dir) => stageFile(dir, 'd/s/h'),
    exit: 128,
  },
  {
    title: 'a skip-worktree lost blob beside an edit',
    lost: 'd/g',
    change: (dir) => {
      skipWorktree(dir, 'd/g');
      setFile(dir, 'd/f', 'local\n');
    },
    exit: 128,
  },
  {
    title: 'a skip-worktree lost blob beside a staged edit',
    lost: 'd/g',
    change: (dir) => {
      skipWorktree(dir, 'd/g');
      stageFile(dir, 'd/f');
    },
    exit: 128,
  },
  {
    title: 'a skip-worktree lost blob of a partial clone beside an edit',
    lost: 'd/g',
    change: (dir) => {
      skipWorktree(dir, 'd/g');
      asPartialClone(dir);
      setFile(dir, 'd/f', 'local\n');
    },
    exit: 0,
  },
  {
    title: 'a skip-worktree lost blob of a partial clone beside a staged edit',
    lost: 'd/g',
    change: (dir) => {
      skipWorktree(dir, 'd/g');
      asPartialClone(dir);
      stageFile(dir, 'd/f');
    },
    exit: 0,
  },
  {
    title: 'an edit of a root file, the blob lost in a directory',
    lost: 'd/g',
    change: (dir) => setFile(dir, 'q', 'local\n'),
    exit: 0,
  },
  {
    title: 'a staged edit of another directory, the blob lost elsewhere',
    lost: 'd/g',
    change: (dir) => stageFile(dir, 'e/y'),
    exit: 0,
  },
  {
    title: 'a deleted root file, the blob lost in a directory',
    lost: 'd/g',
    change: (dir) => rmSync(path.join(dir, 'q')),
    exit: 0,
  },
  {
    title: 'an edit beside a blob lost below it',
    lost: 'd/s/h',
    change: (dir) => setFile(dir, 'd/f', 'local\n'),
    exit: 0,
  },
  {
    title: 'a staged edit beside a blob lost below it',
    lost: 'd/s/h',
    change: (dir) => stageFile(dir, 'd/f'),
    exit: 0,
  },
  {
    title: 'a directory standing where the edited file was',
    lost: 'd/g',
    change: (dir) => {
      rmSync(path.join(dir, 'd/f'));
      setFile(dir, 'd/f/u', 'untracked\n');
    },
    exit: 0,
  },
  {
    title: 'a directory standing where the edited file was, a root edit staged',
    lost: 'd/g',
    change: (dir) => {
      rmSync(path.join(dir, 'd/f'));
      setFile(dir, 'd/f/u', 'untracked\n');
      stageFile(dir, 'q');
    },
    exit: 0,
  },
];

describe.skipIf(!GIT_AVAILABLE)('stash push beside a missing blob interop', () => {
  let pair: PeerPair;
  let repo: Repository | undefined;

  beforeEach(async () => {
    pair = await makePeerPair('stash-missing-blob');
  });

  afterEach(async () => {
    await repo?.dispose();
    await pair.dispose();
  });

  const lose = (dir: string, rel: string): void => {
    const id = git(dir, 'rev-parse', `HEAD:${rel}`).trim();
    unlinkSync(path.join(dir, '.git', 'objects', id.slice(0, 2), id.slice(2)));
  };

  const arrange = async (row: MissingBlobRow): Promise<void> => {
    for (const dir of [pair.peer, pair.ours]) {
      runGit(['init', '-q', '-b', 'main', dir]);
      git(dir, 'config', 'user.name', 'Ada');
      git(dir, 'config', 'user.email', 'ada@example.com');
      for (const [rel, content] of Object.entries(MISSING_BLOB_TREE)) setFile(dir, rel, content);
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', 'base');
      lose(dir, row.lost);
      row.change(dir);
    }
    repo = await openRepository({ cwd: pair.ours });
  };

  const savedTrees = (dir: string): string =>
    tryRunGitWithExit(['-C', dir, 'rev-parse', 'refs/stash^{tree}', 'refs/stash^2^{tree}']).stdout;

  describe.each(MISSING_BLOB_ROWS)('Given $title', (row) => {
    describe('When stash push runs in each', () => {
      it('Then tsgit answers as git does and a refusal leaves the changes where they were', async () => {
        // Arrange
        await arrange(row);

        // Act
        const peerResult = tryRunGitWithExit(['-C', pair.peer, 'stash', 'push', '-q']);
        const error = await (repo as Repository).stash.push().then(
          () => undefined,
          (e: unknown) => e as TsgitError,
        );

        // Assert
        expect(peerResult.exitCode).toBe(row.exit);
        expect(error?.data.code).toBe(row.exit === 0 ? undefined : 'OBJECT_NOT_FOUND');
        expect(lsStage(pair.ours)).toEqual(lsStage(pair.peer));
        expect(git(pair.ours, 'status', '--porcelain')).toEqual(
          git(pair.peer, 'status', '--porcelain'),
        );
        expect(tryRunGit(['-C', pair.ours, 'rev-parse', '--verify', '-q', 'refs/stash']).ok).toBe(
          row.exit === 0,
        );
        expect(savedTrees(pair.ours)).toBe(savedTrees(pair.peer));
      });
    });
  });
});

// ── mode-only sides and held paths, against twin histories ──────────────────

const STASH_IDENTITY_CONFIG = [
  ['user.name', 'Ada'],
  ['user.email', 'ada@example.com'],
] as const;

/** Leaves `ran.txt` behind, so a run of the driver is a file both tools' states hold. */
const STASH_MARKING_DRIVER = 'echo ran >> ran.txt; echo driven > %A';

const STASH_TEXTS = {
  text: { A: 'a\n', B: 'b\n' },
  binary: { A: 'a\0\n', B: 'b\0\n' },
} as const;

const stashTwins = async ({ peer, ours }: PeerPair, verb: 'apply' | 'pop'): Promise<TwinRuns> => {
  const { exitCode, stderr } = tryRunGitWithExit(['-C', peer, 'stash', verb]);
  const repo = await openRepository({ cwd: ours });
  const outcome = await repo.stash[verb]().then((result) => result.kind, errorDataCode);
  await repo.dispose();
  return { exitCode, stderr, outcome };
};

/** The stop state without the commit ids, plus the stash stack. */
const stashState = (dir: string) => {
  const { head: _head, stopped: _stopped, ...rest } = twinState(dir);
  return { ...rest, stack: git(dir, 'stash', 'list') };
};

describe.skipIf(!GIT_AVAILABLE)('stash interop — a side that changes the mode only', () => {
  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('stash-mode-only');
  });

  afterEach(async () => {
    await pair.dispose();
  });

  const SIDES = [
    {
      who: 'we change the mode and the stash the content',
      us: ['exec', 'A'],
      them: ['plain', 'B'],
    },
    {
      who: 'we change the content and the stash the mode',
      us: ['plain', 'B'],
      them: ['exec', 'A'],
    },
    { who: 'both change the content and we the mode', us: ['exec', 'B'], them: ['plain', 'B'] },
    {
      who: 'both change the content and the stash the mode',
      us: ['plain', 'B'],
      them: ['exec', 'B'],
    },
  ] as const;

  describe.each(['apply', 'pop'] as const)('Given a stash %s', (verb) => {
    describe.each([
      { kind: 'text', attributes: '' },
      { kind: 'binary', attributes: '' },
      { kind: 'text', attributes: 'f merge=custom' },
      { kind: 'binary', attributes: 'f merge=custom' },
    ] as const)('and a $kind file under the attributes "$attributes"', ({ kind, attributes }) => {
      const texts = STASH_TEXTS[kind];

      describe.each(SIDES)('When $who', ({ us, them }) => {
        it('Then both tools keep the new content as an executable and run no driver', async () => {
          // Arrange
          await buildTwins(
            pair,
            withRest(
              { f: ['plain', texts.A] },
              { f: [us[0], texts[us[1]]] },
              { f: [them[0], texts[them[1]]] },
              attributes,
            ),
            [...STASH_IDENTITY_CONFIG, ['merge.custom.driver', STASH_MARKING_DRIVER]],
          );
          stashTheSide(pair.peer);
          stashTheSide(pair.ours);
          const sut = stashTwins;

          // Act
          const result = await sut(pair, verb);

          // Assert
          expect(result).toMatchObject({ exitCode: 0, outcome: 'applied' });
          expect(onDisk(pair.peer, 'f')).toBe(`${POSIX ? 'exec' : 'plain'} ${texts.B}`);
          expect(onDisk(pair.peer, 'ran.txt')).toBeUndefined();
          expect(stashState(pair.ours)).toEqual(stashState(pair.peer));
        });
      });
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)('stash interop — local changes to a conflicted file', () => {
  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('stash-held');
  });

  afterEach(async () => {
    await pair.dispose();
  });

  const BINARY = withRest(
    { f: ['plain', 'b\0'] },
    { f: ['plain', 'o\0'] },
    { f: ['plain', 't\0'] },
  );
  const MODIFY_DELETE = withRest({ f: ['plain', 'A\n'] }, { f: ['plain', 'B\n'] }, {});

  describe.each(['apply', 'pop'] as const)('Given a stash %s', (verb) => {
    describe.each([
      { label: 'both change a binary file', history: BINARY, stages: '123' },
      { label: 'the stash deletes the file we change', history: MODIFY_DELETE, stages: '12' },
    ])('and $label', ({ history, stages }) => {
      describe.each([EDITED, DELETED])('with our file $state', (change) => {
        describe('When both tools apply it', () => {
          it('Then both stop on the conflict and leave the file as it stands', async () => {
            // Arrange
            await buildTwins(pair, history, STASH_IDENTITY_CONFIG);
            stashTheSide(pair.peer);
            stashTheSide(pair.ours);
            change.apply(pair, 'f');
            const sut = stashTwins;

            // Act
            const result = await sut(pair, verb);

            // Assert
            expect(result).toMatchObject({ exitCode: 1, outcome: 'conflict' });
            expect(stagesOf(pair.peer, 'f')).toBe(stages);
            expect(onDisk(pair.peer, 'f')).toBe(change.expected);
            expect(stashState(pair.ours)).toEqual(stashState(pair.peer));
          });
        });
      });
    });
  });
});
