/**
 * Cross-tool interop — `merge` non-conflict materialisation. Builds the same
 * diverged graph in a canonical-git peer and a tsgit repo (pinned identity, so
 * the setup commit SHAs match — proven by `commit-interop.test.ts`), then runs
 * `repo.merge.run` and `git merge`, asserting HEAD (`git rev-parse`), index
 * (`git ls-files --stage`), and the working tree agree for the fast-forward and
 * clean true-merge paths, plus a dirty-worktree co-refusal.
 *
 * @proves
 *   surface:        repo.merge.run
 *   bucket:         cross-tool-interop
 *   unique:         merge fast-forward + clean true-merge materialise worktree+index like git
 *   interopSurface: merge
 */
import { mkdirSync, readFileSync, statSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { TsgitError } from '../../src/domain/error.js';
import { errorDataCode } from '../../src/domain/error-data-code.js';
import type { AuthorIdentity } from '../../src/domain/objects/index.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import {
  GIT_AVAILABLE,
  lsStage,
  makePeerPair,
  type PeerPair,
  runGit,
  runGitEnv,
  tryRunGit,
  tryRunGitWithExit,
} from './interop-helpers.js';
import {
  abortTwins,
  buildTwins,
  DELETED,
  EDITED,
  entryIn,
  forgetBlob,
  inBoth,
  type LocalChange,
  madeExecutable,
  mergeTwins,
  onDisk,
  POSIX,
  RETARGETED,
  stagesOf,
  type TwinHistory,
  twinState,
  withRest,
} from './merge-twin-fixtures.js';

const AUTHOR: AuthorIdentity = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

const COMMIT_ENV: NodeJS.ProcessEnv = {
  ...runGitEnv(),
  GIT_AUTHOR_NAME: AUTHOR.name,
  GIT_AUTHOR_EMAIL: AUTHOR.email,
  GIT_AUTHOR_DATE: `${AUTHOR.timestamp} ${AUTHOR.timezoneOffset}`,
  GIT_COMMITTER_NAME: AUTHOR.name,
  GIT_COMMITTER_EMAIL: AUTHOR.email,
  GIT_COMMITTER_DATE: `${AUTHOR.timestamp} ${AUTHOR.timezoneOffset}`,
};

interface MergeSnapshot {
  readonly head: string;
  readonly stage: string;
}

/** git's local-changes prose block, reconstructed from the structured array. */
const localChangesBlock = (paths: ReadonlyArray<string>): string =>
  [
    'error: Your local changes to the following files would be overwritten by merge:',
    ...paths.map((p) => `\t${p}`),
    'Please commit your changes or stash them before you merge.',
  ].join('\n');

describe.skipIf(!GIT_AVAILABLE)('merge interop — non-conflict materialisation', () => {
  let pair: PeerPair;
  let repo: Repository;

  beforeEach(async () => {
    pair = await makePeerPair('merge');
    runGit(['init', '-q', '-b', 'main', pair.peer]);
    repo = await openRepository({ cwd: pair.ours });
    await repo.init();
  });

  afterEach(async () => {
    await repo.dispose();
    await pair.dispose();
  });

  const writeBoth = async (rel: string, content: string): Promise<void> => {
    await writeFile(path.join(pair.peer, rel), content);
    await writeFile(path.join(pair.ours, rel), content);
  };

  const commitBothStaged = async (message: string): Promise<void> => {
    runGit(['-C', pair.peer, 'commit', '-q', '-m', message], {
      env: COMMIT_ENV,
    });
    await repo.commit({ message, author: AUTHOR, committer: AUTHOR });
  };

  const commitBoth = async (message: string, paths: ReadonlyArray<string>): Promise<void> => {
    runGit(['-C', pair.peer, 'add', ...paths]);
    await repo.add(paths);
    await commitBothStaged(message);
  };

  const branchBoth = async (name: string): Promise<void> => {
    runGit(['-C', pair.peer, 'checkout', '-q', '-b', name]);
    await repo.branch.create({ name });
    await repo.checkout({ rev: name });
  };

  const checkoutBoth = async (rev: string): Promise<void> => {
    runGit(['-C', pair.peer, 'checkout', '-q', rev]);
    await repo.checkout({ rev });
  };

  const removeBoth = async (rel: string): Promise<void> => {
    runGit(['-C', pair.peer, 'rm', '-q', rel]);
    await repo.rm([rel]);
  };

  const mergeBoth = async (rev: string, message: string): Promise<void> => {
    runGit(['-C', pair.peer, 'merge', '--no-ff', '-m', message, rev], { env: COMMIT_ENV });
    await repo.merge.run({ rev, message, author: AUTHOR, committer: AUTHOR });
  };

  const readMaybe = async (dir: string, rel: string): Promise<string | null> => {
    try {
      return await readFile(path.join(dir, rel), 'utf8');
    } catch {
      return null;
    }
  };

  const pathExists = async (dir: string, rel: string): Promise<boolean> => {
    try {
      await stat(path.join(dir, rel));
      return true;
    } catch {
      return false;
    }
  };

  const snapshot = (dir: string): MergeSnapshot => ({
    head: runGit(['-C', dir, 'rev-parse', 'HEAD']).trim(),
    stage: lsStage(dir),
  });

  describe('Given an ancestor target that adds a file', () => {
    describe('When the merge fast-forwards on both tools', () => {
      it('Then HEAD, index, and working tree match git, with the added file present', async () => {
        // Arrange — base f.txt; feature +m.txt; main stays at base.
        await writeBoth('f.txt', 'base\n');
        await commitBoth('base', ['f.txt']);
        await branchBoth('feature');
        await writeBoth('m.txt', 'm\n');
        await commitBoth('feature-add', ['m.txt']);
        await checkoutBoth('main');

        // Act — git fast-forwards; repo.merge fast-forwards.
        runGit(['-C', pair.peer, 'merge', '--ff-only', '-q', 'feature']);
        const result = await repo.merge.run({ rev: 'feature', author: AUTHOR });

        // Assert — identical HEAD + index, and m.txt materialised on disk.
        expect(result.kind).toBe('fast-forward');
        expect(snapshot(pair.ours)).toEqual(snapshot(pair.peer));
        expect(await readMaybe(pair.ours, 'm.txt')).toBe('m\n');
      });
    });
  });

  describe('Given a change staged on a path the fast-forward leaves alone', () => {
    describe('When the merge fast-forwards on both tools', () => {
      it('Then both keep the staged entry and its file, as git two-way checkout does', async () => {
        // Arrange — base f.txt + s.txt; feature +m.txt; main stages a change to s.txt.
        await writeBoth('f.txt', 'base\n');
        await writeBoth('s.txt', 'one\n');
        await commitBoth('base', ['f.txt', 's.txt']);
        await branchBoth('feature');
        await writeBoth('m.txt', 'm\n');
        await commitBoth('feature-add', ['m.txt']);
        await checkoutBoth('main');
        await writeBoth('s.txt', 'staged\n');
        runGit(['-C', pair.peer, 'add', 's.txt']);
        await repo.add(['s.txt']);

        // Act
        runGit(['-C', pair.peer, 'merge', '--ff-only', '-q', 'feature']);
        const result = await repo.merge.run({ rev: 'feature', author: AUTHOR });

        // Assert
        expect(result.kind).toBe('fast-forward');
        expect(snapshot(pair.ours)).toEqual(snapshot(pair.peer));
        expect(runGit(['-C', pair.ours, 'ls-files', '--stage', 's.txt'])).toBe(
          runGit(['-C', pair.peer, 'ls-files', '--stage', 's.txt']),
        );
        expect(runGit(['-C', pair.ours, 'status', '--porcelain'])).toBe('M  s.txt\n');
        expect(await readMaybe(pair.ours, 's.txt')).toBe('staged\n');
      });
    });
  });

  describe.each(['false', 'true'] as const)(
    'Given a file dir staged on main where tgt holds dir/x and core.ignorecase is %s',
    (ignoreCase) => {
      const stageFileOnMain = async (): Promise<void> => {
        for (const dir of [pair.peer, pair.ours]) {
          runGit(['-C', dir, 'config', 'core.ignorecase', ignoreCase]);
        }
        await repo.dispose();
        repo = await openRepository({ cwd: pair.ours });
        await writeBoth('f', 'f\n');
        await commitBoth('base', ['f']);
        await branchBoth('tgt');
        await mkdir(path.join(pair.peer, 'dir'));
        await mkdir(path.join(pair.ours, 'dir'));
        await writeBoth('dir/x', 'x\n');
        await commitBoth('target-add', ['dir/x']);
        await checkoutBoth('main');
        await writeBoth('dir', 's\n');
        runGit(['-C', pair.peer, 'add', 'dir']);
        await repo.add(['dir']);
      };

      const untrackedBlock = (paths: ReadonlyArray<string>): string =>
        [
          'error: The following untracked working tree files would be overwritten by merge:',
          ...paths.map((p) => `\t${p}`),
        ].join('\n');

      const status = (dir: string): string =>
        runGit(['-C', dir, 'status', '--porcelain', '--untracked-files=all']);

      const expectSameOutcome = async (
        peerRun: { readonly exitCode: number; readonly stderr: string },
        oursRun: Promise<unknown>,
      ): Promise<void> => {
        expect(peerRun.exitCode).toBe(ignoreCase === 'true' ? 0 : 1);
        const caught = await oursRun.then(
          () => undefined,
          (error: unknown) => error as TsgitError,
        );
        expect(caught === undefined).toBe(peerRun.exitCode === 0);
        if (caught === undefined) {
          expect(snapshot(pair.ours)).toEqual(snapshot(pair.peer));
          expect(status(pair.ours)).toBe(status(pair.peer));
          expect((await stat(path.join(pair.ours, 'dir'))).isDirectory()).toBe(true);
          expect((await stat(path.join(pair.peer, 'dir'))).isDirectory()).toBe(true);
          return;
        }
        expect(caught.data).toEqual({
          code: 'WORKING_TREE_DIRTY',
          localChanges: [],
          untracked: ['dir'],
        });
        expect(peerRun.stderr).toContain(untrackedBlock(['dir']));
        expect(lsStage(pair.ours)).toBe(lsStage(pair.peer));
        expect(await readMaybe(pair.ours, 'dir')).toBe(await readMaybe(pair.peer, 'dir'));
      };

      describe('When both tools fast-forward', () => {
        it('Then tsgit refuses or replaces dir exactly as git does', async () => {
          // Arrange
          await stageFileOnMain();

          // Act
          const peerRun = tryRunGitWithExit(['-C', pair.peer, 'merge', '--ff-only', '-q', 'tgt']);
          const oursRun = repo.merge.run({ rev: 'tgt', author: AUTHOR });

          // Assert
          await expectSameOutcome(peerRun, oursRun);
        });
      });

      describe('When both tools squash', () => {
        it('Then tsgit refuses or replaces dir exactly as git does', async () => {
          // Arrange
          await stageFileOnMain();

          // Act
          const peerRun = tryRunGitWithExit(['-C', pair.peer, 'merge', '--squash', '-q', 'tgt'], {
            env: COMMIT_ENV,
          });
          const oursRun = repo.merge.run({ rev: 'tgt', squash: true, author: AUTHOR });

          // Assert
          await expectSameOutcome(peerRun, oursRun);
        });
      });
    },
  );

  describe('Given a change staged on a path a true merge leaves alone', () => {
    describe('When both tools merge', () => {
      it('Then both refuse the dirty index before writing anything', async () => {
        // Arrange — base f.txt + s.txt; feature +m.txt; main +o.txt then stages a change to s.txt.
        await writeBoth('f.txt', 'base\n');
        await writeBoth('s.txt', 'one\n');
        await commitBoth('base', ['f.txt', 's.txt']);
        await branchBoth('feature');
        await writeBoth('m.txt', 'm\n');
        await commitBoth('feature-add', ['m.txt']);
        await checkoutBoth('main');
        await writeBoth('o.txt', 'o\n');
        await commitBoth('main-add', ['o.txt']);
        await writeBoth('s.txt', 'staged\n');
        runGit(['-C', pair.peer, 'add', 's.txt']);
        await repo.add(['s.txt']);
        const before = snapshot(pair.ours);

        // Act
        const peerRun = tryRunGit(['-C', pair.peer, 'merge', '-q', '--no-edit', 'feature'], {
          env: COMMIT_ENV,
        });
        const code = await repo.merge.run({ rev: 'feature', author: AUTHOR }).then(
          () => undefined,
          (err: unknown) => errorDataCode(err),
        );

        // Assert
        expect(peerRun.ok).toBe(false);
        expect(peerRun.stderr).toContain(
          'Your local changes to the following files would be overwritten by merge',
        );
        expect(code).toBe('WORKING_TREE_DIRTY');
        expect(snapshot(pair.ours)).toEqual(before);
        expect(snapshot(pair.ours)).toEqual(snapshot(pair.peer));
        expect(await pathExists(pair.ours, '.git/MERGE_HEAD')).toBe(false);
      });
    });
  });

  describe('Given diverged histories with a theirs-only add', () => {
    describe('When the clean true-merge runs on both tools', () => {
      it('Then HEAD, index, and working tree match git, with the added file present', async () => {
        // Arrange — base f.txt; theirs +m.txt; ours +a.txt (disjoint → clean).
        await writeBoth('f.txt', 'base\n');
        await commitBoth('base', ['f.txt']);
        await branchBoth('theirs');
        await writeBoth('m.txt', 'm\n');
        await commitBoth('theirs-add', ['m.txt']);
        await checkoutBoth('main');
        await writeBoth('a.txt', 'a\n');
        await commitBoth('ours-add', ['a.txt']);

        // Act
        await mergeBoth('theirs', 'merge theirs');

        // Assert — identical merge commit + index, and m.txt on disk.
        expect(snapshot(pair.ours)).toEqual(snapshot(pair.peer));
        expect(await readMaybe(pair.ours, 'm.txt')).toBe('m\n');
        expect(await readMaybe(pair.ours, 'a.txt')).toBe('a\n');
      });
    });
  });

  describe('Given each side edits a different region of the same file', () => {
    describe('When the clean content merge runs on both tools', () => {
      it('Then HEAD, index, and working tree match git, with both edits merged', async () => {
        // Arrange — base 3-line file; ours edits line1; theirs edits line3.
        await writeBoth('file.txt', 'line1\nline2\nline3\n');
        await commitBoth('base', ['file.txt']);
        await branchBoth('theirs');
        await writeBoth('file.txt', 'line1\nline2\nTHEIRS\n');
        await commitBoth('theirs-edit', ['file.txt']);
        await checkoutBoth('main');
        await writeBoth('file.txt', 'OURS\nline2\nline3\n');
        await commitBoth('ours-edit', ['file.txt']);

        // Act
        await mergeBoth('theirs', 'merge theirs');

        // Assert — identical merge commit + index, both edits on disk.
        expect(snapshot(pair.ours)).toEqual(snapshot(pair.peer));
        expect(await readMaybe(pair.ours, 'file.txt')).toBe('OURS\nline2\nTHEIRS\n');
      });
    });
  });

  describe('Given diverged histories on a many-line file with non-overlapping single-line edits', () => {
    describe('When the clean content merge runs on both tools', () => {
      it('Then HEAD, index, and working tree match git, with both edits merged and no conflict markers', async () => {
        // Arrange — a 100 001-line base file; theirs edits one line near the
        // start, ours edits a different line far away — non-overlapping, so
        // both tools auto-merge cleanly. The file is over the former 100 000-line
        // isBinary cap and the former 50 000-line diffLines cap, but each side's
        // edit distance from base is 2 (one delete, one insert) — this is the
        // surface a size-based diff cap would have made worse (a whole-file
        // conflict where git merges clean).
        const count = 100_001;
        const baseLines = Array.from({ length: count }, (_, i) => `line-${i}`);
        const base = `${baseLines.join('\n')}\n`;
        await writeBoth('file.txt', base);
        await commitBoth('base', ['file.txt']);
        await branchBoth('theirs');
        const theirsLines = [...baseLines];
        theirsLines[5] = 'THEIRS';
        await writeBoth('file.txt', `${theirsLines.join('\n')}\n`);
        await commitBoth('theirs-edit', ['file.txt']);
        await checkoutBoth('main');
        const oursLines = [...baseLines];
        oursLines[count - 5] = 'OURS';
        await writeBoth('file.txt', `${oursLines.join('\n')}\n`);
        await commitBoth('ours-edit', ['file.txt']);

        // Act
        await mergeBoth('theirs', 'merge theirs');

        // Assert — identical merge commit + index, both edits present, and no
        // conflict markers (a whole-file conflict is what this pair produced
        // before the edit-distance bail replaced the input-size cap).
        expect(snapshot(pair.ours)).toEqual(snapshot(pair.peer));
        const merged = await readMaybe(pair.ours, 'file.txt');
        expect(merged).not.toBeNull();
        expect(merged).toContain('THEIRS');
        expect(merged).toContain('OURS');
        expect(merged).not.toContain('<<<<<<<');
        expect(merged).not.toContain('=======');
        expect(merged).not.toContain('>>>>>>>');
      });
    });
  });

  describe('Given theirs deletes a file ours leaves untouched', () => {
    describe('When the clean true-merge runs on both tools', () => {
      it('Then HEAD, index, and working tree match git, with the file removed', async () => {
        // Arrange — base a.txt + b.txt; theirs deletes a.txt; ours +c.txt.
        await writeBoth('a.txt', 'a\n');
        await writeBoth('b.txt', 'b\n');
        await commitBoth('base', ['a.txt', 'b.txt']);
        await branchBoth('theirs');
        await removeBoth('a.txt');
        await commitBothStaged('theirs-delete');
        await checkoutBoth('main');
        await writeBoth('c.txt', 'c\n');
        await commitBoth('ours-add', ['c.txt']);

        // Act
        await mergeBoth('theirs', 'merge theirs');

        // Assert — identical merge commit + index, a.txt gone from disk.
        expect(snapshot(pair.ours)).toEqual(snapshot(pair.peer));
        expect(await pathExists(pair.ours, 'a.txt')).toBe(false);
        expect(await readMaybe(pair.ours, 'b.txt')).toBe('b\n');
      });
    });
  });

  describe('Given a local edit to a path the clean merge would overwrite', () => {
    describe('When merge runs on both tools', () => {
      it('Then both refuse without mutating HEAD, index, or the dirty file', async () => {
        // Arrange — base f.txt; theirs edits f.txt; ours +o.txt; then drift f.txt.
        await writeBoth('f.txt', 'base\n');
        await commitBoth('base', ['f.txt']);
        await branchBoth('theirs');
        await writeBoth('f.txt', 'theirs\n');
        await commitBoth('theirs-edit', ['f.txt']);
        await checkoutBoth('main');
        await writeBoth('o.txt', 'o\n');
        await commitBoth('ours-add', ['o.txt']);
        await writeBoth('f.txt', 'DIRTY\n');
        const before = snapshot(pair.ours);

        // Act — git refuses; repo.merge refuses with WORKING_TREE_DIRTY.
        const peerResult = tryRunGit(
          ['-C', pair.peer, 'merge', '--no-ff', '-m', 'merge theirs', 'theirs'],
          { env: COMMIT_ENV },
        );
        let code: string | undefined;
        try {
          await repo.merge.run({ rev: 'theirs', message: 'merge theirs', author: AUTHOR });
        } catch (caught) {
          code = (caught as { readonly data?: { readonly code?: string } }).data?.code;
        }

        // Assert — both refuse, leaving HEAD + index + the dirty bytes intact.
        expect(peerResult.ok).toBe(false);
        expect(code).toBe('WORKING_TREE_DIRTY');
        expect(snapshot(pair.ours)).toEqual(before);
        expect(await readMaybe(pair.ours, 'f.txt')).toBe('DIRTY\n');
      });
    });
  });

  describe('Given multiple non-ASCII paths a clean merge would overwrite are dirty', () => {
    describe('When merge runs on both tools', () => {
      it('Then both list the paths in raw-byte order, not UTF-16 code-unit order', async () => {
        // Arrange — three names where the supplementary-plane emoji (UTF-8 lead
        // 0xF0) sorts AFTER the high-BMP private-use char (UTF-8 lead 0xEF) by
        // bytes, yet BEFORE it by UTF-16 code units. theirs edits all three
        // (clean, theirs-only); ours adds a disjoint file; then all three drift
        // dirty so the clean merge would overwrite local changes.
        const cjk = 'f-\u{4E2D}.txt';
        const emoji = 'f-\u{1F600}.txt';
        const bmp = 'f-\u{F8FF}.txt';
        const byteOrder = [cjk, bmp, emoji];
        await writeBoth(cjk, 'base\n');
        await writeBoth(emoji, 'base\n');
        await writeBoth(bmp, 'base\n');
        await commitBoth('base', [cjk, emoji, bmp]);
        await branchBoth('theirs');
        await writeBoth(cjk, 'theirs\n');
        await writeBoth(emoji, 'theirs\n');
        await writeBoth(bmp, 'theirs\n');
        await commitBoth('theirs-edit', [cjk, emoji, bmp]);
        await checkoutBoth('main');
        await writeBoth('o.txt', 'o\n');
        await commitBoth('ours-add', ['o.txt']);
        for (const name of byteOrder) {
          await writeFile(path.join(pair.peer, name), 'DIRTY\n');
          await writeFile(path.join(pair.ours, name), 'DIRTY\n');
        }

        // Act — git refuses; repo.merge refuses with WORKING_TREE_DIRTY.
        const peerResult = tryRunGit(
          [
            '-C',
            pair.peer,
            '-c',
            'core.quotePath=false',
            'merge',
            '--no-ff',
            '-m',
            'merge theirs',
            'theirs',
          ],
          { env: COMMIT_ENV },
        );
        let data: { readonly code?: string; readonly localChanges?: ReadonlyArray<string> } = {};
        try {
          await repo.merge.run({ rev: 'theirs', message: 'merge theirs', author: AUTHOR });
        } catch (caught) {
          data = (caught as { readonly data?: typeof data }).data ?? {};
        }

        // Assert — tsgit's structured array is byte-sorted and equals the order
        // git prints in its reconstructed refusal block (byte order, not UTF-16).
        expect(peerResult.ok).toBe(false);
        expect(data.code).toBe('WORKING_TREE_DIRTY');
        expect(data.localChanges).toEqual(byteOrder);
        expect(peerResult.stderr).toContain(localChangesBlock(byteOrder));
      });
    });
  });

  const origHeadBytes = async (dir: string): Promise<string | null> =>
    readMaybe(dir, '.git/ORIG_HEAD');

  const seedDiverged = async (): Promise<void> => {
    await writeBoth('f.txt', 'base\n');
    await commitBoth('base', ['f.txt']);
    await branchBoth('theirs');
    await writeBoth('t.txt', 't\n');
    await commitBoth('theirs-add', ['t.txt']);
    await checkoutBoth('main');
    await writeBoth('o.txt', 'o\n');
    await commitBoth('ours-add', ['o.txt']);
  };

  describe('Given diverged histories', () => {
    describe('When the clean merge, --no-ff, or an --ff-only refusal runs on both tools', () => {
      it('Then ORIG_HEAD bytes equal git (OH1, OH4, OH7)', async () => {
        // Arrange
        await seedDiverged();
        const refused = tryRunGit(['-C', pair.peer, 'merge', '--ff-only', 'theirs'], {
          env: COMMIT_ENV,
        });
        await repo.merge.run({ rev: 'theirs', fastForward: 'only' }).catch(() => undefined);
        const oursAfterRefusal = await origHeadBytes(pair.ours);
        const peerAfterRefusal = await origHeadBytes(pair.peer);

        // Act
        await mergeBoth('theirs', 'merge theirs');

        // Assert
        expect(refused.ok).toBe(false);
        expect(oursAfterRefusal).toBe(peerAfterRefusal);
        expect(oursAfterRefusal).not.toBeNull();
        expect(await origHeadBytes(pair.ours)).toBe(await origHeadBytes(pair.peer));
        expect(await pathExists(pair.ours, '.git/logs/ORIG_HEAD')).toBe(false);
      });
    });

    describe('When an untracked file blocks the merge on both tools', () => {
      it('Then ORIG_HEAD bytes equal git (OH8)', async () => {
        // Arrange
        await seedDiverged();
        await writeBoth('t.txt', 'untracked\n');

        // Act
        const peerResult = tryRunGit(['-C', pair.peer, 'merge', '--no-ff', '-m', 'm', 'theirs'], {
          env: COMMIT_ENV,
        });
        await repo.merge
          .run({ rev: 'theirs', message: 'm', author: AUTHOR })
          .catch(() => undefined);

        // Assert
        expect(peerResult.ok).toBe(false);
        expect(await origHeadBytes(pair.ours)).toBe(await origHeadBytes(pair.peer));
        expect(await origHeadBytes(pair.ours)).not.toBeNull();
      });
    });
  });

  describe('Given a fast-forwardable or up-to-date target', () => {
    describe('When merge runs on both tools', () => {
      it('Then ORIG_HEAD bytes equal git (OH2, OH3)', async () => {
        // Arrange
        await writeBoth('f.txt', 'base\n');
        await commitBoth('base', ['f.txt']);
        await branchBoth('feature');
        await writeBoth('m.txt', 'm\n');
        await commitBoth('feature-add', ['m.txt']);
        await checkoutBoth('main');

        // Act — fast-forward, then up-to-date.
        runGit(['-C', pair.peer, 'merge', '--ff-only', '-q', 'feature']);
        await repo.merge.run({ rev: 'feature', author: AUTHOR });
        const oursAfterFastForward = await origHeadBytes(pair.ours);
        const peerAfterFastForward = await origHeadBytes(pair.peer);
        runGit(['-C', pair.peer, 'merge', '-q', 'feature']);
        await repo.merge.run({ rev: 'feature', author: AUTHOR });

        // Assert
        expect(oursAfterFastForward).toBe(peerAfterFastForward);
        expect(oursAfterFastForward).not.toBeNull();
        expect(await origHeadBytes(pair.ours)).toBe(await origHeadBytes(pair.peer));
      });
    });
  });

  describe('Given a conflicting merge', () => {
    describe('When merge runs on both tools', () => {
      it('Then ORIG_HEAD bytes equal git (OH6)', async () => {
        // Arrange
        await writeBoth('f.txt', 'base\n');
        await commitBoth('base', ['f.txt']);
        await branchBoth('theirs');
        await writeBoth('f.txt', 'theirs\n');
        await commitBoth('theirs-edit', ['f.txt']);
        await checkoutBoth('main');
        await writeBoth('f.txt', 'ours\n');
        await commitBoth('ours-edit', ['f.txt']);

        // Act
        const peerResult = tryRunGit(['-C', pair.peer, 'merge', '--no-ff', '-m', 'm', 'theirs'], {
          env: COMMIT_ENV,
        });
        await repo.merge.run({ rev: 'theirs', message: 'm', author: AUTHOR });

        // Assert
        expect(peerResult.ok).toBe(false);
        expect(await origHeadBytes(pair.ours)).toBe(await origHeadBytes(pair.peer));
        expect(await origHeadBytes(pair.ours)).not.toBeNull();
      });
    });
  });

  describe.each([
    { value: 'false', diverged: false, kind: 'merge' },
    { value: 'bogus', diverged: false, kind: 'fast-forward' },
    { value: 'only', diverged: true, kind: 'NON_FAST_FORWARD' },
  ] as const)('Given merge.ff=$value on both tools', ({ value, diverged, kind }) => {
    describe('When both tools merge with no fast-forward flag', () => {
      it(`Then both conclude alike: ${kind}`, async () => {
        // Arrange
        await writeBoth('f.txt', 'base\n');
        await commitBoth('base', ['f.txt']);
        await branchBoth('feature');
        await writeBoth('m.txt', 'm\n');
        await commitBoth('feature-add', ['m.txt']);
        await checkoutBoth('main');
        if (diverged) {
          await writeBoth('o.txt', 'o\n');
          await commitBoth('ours-add', ['o.txt']);
        }
        runGit(['-C', pair.peer, 'config', 'merge.ff', value]);
        runGit(['-C', pair.ours, 'config', 'merge.ff', value]);
        const peerResult = tryRunGit(['-C', pair.peer, 'merge', '-m', 'm', 'feature'], {
          env: COMMIT_ENV,
        });
        const sut = repo.merge;

        // Act
        const result = await sut
          .run({ rev: 'feature', message: 'm', author: AUTHOR, committer: AUTHOR })
          .then((outcome) => outcome.kind)
          .catch(errorDataCode);

        // Assert
        expect(result).toBe(kind);
        expect(peerResult.ok).toBe(kind !== 'NON_FAST_FORWARD');
        expect(snapshot(pair.ours)).toEqual(snapshot(pair.peer));
      });
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)('merge interop — a side that changes the mode only', () => {
  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('merge-mode-only');
  });

  afterEach(async () => {
    await pair.dispose();
  });

  const SIDES = [
    { who: 'we change the mode and they the content', us: ['exec', 'A'], them: ['plain', 'B'] },
    { who: 'we change the content and they the mode', us: ['plain', 'B'], them: ['exec', 'A'] },
    { who: 'both change the content and we the mode', us: ['exec', 'B'], them: ['plain', 'B'] },
    { who: 'both change the content and they the mode', us: ['plain', 'B'], them: ['exec', 'B'] },
  ] as const;

  describe.each([
    { kind: 'text', attributes: '', texts: { A: 'a\n', B: 'b\n' } },
    { kind: 'text', attributes: 'f merge=union', texts: { A: 'a\n', B: 'b\n' } },
    { kind: 'binary', attributes: '', texts: { A: 'a\0\n', B: 'b\0\n' } },
    { kind: 'binary', attributes: 'f merge=union', texts: { A: 'a\0\n', B: 'b\0\n' } },
  ])('Given a $kind file under the attributes "$attributes"', ({ attributes, texts }) => {
    const historyOf = ({ us, them }: (typeof SIDES)[number]): TwinHistory =>
      withRest(
        { f: ['plain', texts.A] },
        { f: [us[0], texts[us[1]]] },
        { f: [them[0], texts[them[1]]] },
        attributes,
      );

    describe.each(SIDES)('When $who', (sides) => {
      it('Then both tools commit the new content as an executable', async () => {
        // Arrange
        await buildTwins(pair, historyOf(sides));
        const sut = mergeTwins;

        // Act
        const result = await sut(pair);

        // Assert
        expect(result).toMatchObject({ exitCode: 0, outcome: 'merge' });
        expect(entryIn(pair.peer, 'HEAD', 'f')).toMatch(/^100755 /);
        expect(onDisk(pair.peer, 'f')).toBe(`${POSIX ? 'exec' : 'plain'} ${texts.B}`);
        expect(twinState(pair.ours)).toEqual(twinState(pair.peer));
      });
    });

    describe.each(SIDES.slice(0, 2))('When $who and the base blob is missing', (sides) => {
      it('Then both tools merge without reading it', async () => {
        // Arrange
        await buildTwins(pair, historyOf(sides));
        forgetBlob(pair, texts.A);
        const sut = mergeTwins;

        // Act
        const result = await sut(pair);

        // Assert
        expect(result).toMatchObject({ exitCode: 0, outcome: 'merge' });
        expect(entryIn(pair.peer, 'HEAD', 'f')).toMatch(/^100755 /);
        expect(onDisk(pair.peer, 'f')).toBe(`${POSIX ? 'exec' : 'plain'} ${texts.B}`);
        expect(twinState(pair.ours)).toEqual(twinState(pair.peer));
      });
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)('merge interop — local changes to a conflicted file', () => {
  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('merge-held');
  });

  afterEach(async () => {
    await pair.dispose();
  });

  const MODE_CLASH = withRest({}, { f: ['plain', 'A\n'] }, { f: ['exec', 'A\n'] });
  const BINARY = withRest(
    { f: ['plain', 'b\0'] },
    { f: ['plain', 'o\0'] },
    { f: ['plain', 't\0'] },
  );
  const MODIFY_DELETE = withRest({ f: ['plain', 'A\n'] }, { f: ['plain', 'B\n'] }, {});

  interface HeldShape {
    readonly label: string;
    readonly history: TwinHistory;
    readonly stages: string;
    readonly changes: ReadonlyArray<LocalChange>;
    /** Our file, and the blob it needs no read of; a binary merge reads both sides. */
    readonly unread?: { readonly blob: string; readonly file: string };
    readonly posixOnly?: boolean;
  }

  const EVERY_SHAPE: ReadonlyArray<HeldShape> = [
    {
      label: 'both add one blob at two modes',
      history: MODE_CLASH,
      stages: '23',
      changes: [EDITED, DELETED, madeExecutable('A\n')],
      unread: { blob: 'A\n', file: 'plain A\n' },
    },
    {
      label: 'both change a binary file',
      history: BINARY,
      stages: '123',
      changes: [EDITED, DELETED, madeExecutable('o\0')],
    },
    {
      label: 'they delete the file we change',
      history: MODIFY_DELETE,
      stages: '12',
      changes: [EDITED, DELETED, madeExecutable('B\n')],
      unread: { blob: 'B\n', file: 'plain B\n' },
    },
    {
      label: 'both add a symlink',
      history: withRest({}, { f: ['link', 'to-ours'] }, { f: ['link', 'to-theirs'] }),
      stages: '23',
      changes: [RETARGETED, DELETED],
      unread: { blob: 'to-ours', file: 'link to-ours' },
      posixOnly: true,
    },
    {
      label: 'we add a symlink where they add a file',
      history: withRest({}, { f: ['link', 'to-ours'] }, { f: ['plain', 'theirs\n'] }),
      stages: '2',
      changes: [RETARGETED],
      unread: { blob: 'to-ours', file: 'link to-ours' },
      posixOnly: true,
    },
    {
      label: 'both turn a symlink into one blob at two modes',
      history: withRest({ f: ['link', 'A'] }, { f: ['plain', 'B\n'] }, { f: ['exec', 'B\n'] }),
      stages: '123',
      changes: [],
      unread: { blob: 'B\n', file: 'plain B\n' },
    },
    {
      label: 'both turn a symlink into a file and only we change the blob',
      history: withRest({ f: ['link', 'A'] }, { f: ['plain', 'B\n'] }, { f: ['exec', 'A'] }),
      stages: '123',
      changes: [],
      unread: { blob: 'B\n', file: 'plain B\n' },
    },
  ];
  const SHAPES = EVERY_SHAPE.filter((shape) => POSIX || shape.posixOnly !== true);

  const CHANGED_ROWS = SHAPES.flatMap(({ changes, ...shape }) =>
    changes
      .filter((change) => POSIX || change.posixOnly !== true)
      .map((change) => ({ ...shape, ...change })),
  );

  describe.each(CHANGED_ROWS)('Given $label and our file $state', (row) => {
    describe('When both tools merge', () => {
      it('Then both stop on the conflict and leave the file as it stands', async () => {
        // Arrange
        await buildTwins(pair, row.history);
        row.apply(pair, 'f');
        const sut = mergeTwins;

        // Act
        const result = await sut(pair);

        // Assert
        expect(result).toMatchObject({ exitCode: 1, outcome: 'conflict' });
        expect(stagesOf(pair.peer, 'f')).toBe(row.stages);
        expect(entryIn(pair.peer, 'AUTO_MERGE', 'f')).toBe(entryIn(pair.peer, 'HEAD', 'f'));
        expect(onDisk(pair.peer, 'f')).toBe(row.expected);
        expect(twinState(pair.ours)).toEqual(twinState(pair.peer));
      });
    });
  });

  const UNREAD_ROWS = SHAPES.flatMap(({ unread, ...shape }) =>
    unread === undefined ? [] : [{ ...shape, ...unread }],
  );

  describe.each(UNREAD_ROWS)('Given $label and our blob is missing', (row) => {
    describe('When both tools merge', () => {
      it('Then both stop on the conflict without reading it', async () => {
        // Arrange
        await buildTwins(pair, row.history);
        forgetBlob(pair, row.blob);
        const sut = mergeTwins;

        // Act
        const result = await sut(pair);

        // Assert
        expect(result).toMatchObject({ exitCode: 1, outcome: 'conflict' });
        expect(stagesOf(pair.peer, 'f')).toBe(row.stages);
        expect(entryIn(pair.peer, 'AUTO_MERGE', 'f')).toBe(entryIn(pair.peer, 'HEAD', 'f'));
        expect(onDisk(pair.peer, 'f')).toBe(row.file);
        expect(twinState(pair.ours)).toEqual(twinState(pair.peer));
      });
    });
  });

  const REFUSED_ROWS = [
    {
      label: 'both change a text file',
      history: withRest({ f: ['plain', 'b\n'] }, { f: ['plain', 'o\n'] }, { f: ['plain', 't\n'] }),
      text: 'o\n',
    },
    {
      label: 'both change a binary file and they make it executable',
      history: withRest({ f: ['plain', 'b\0'] }, { f: ['plain', 'o\0'] }, { f: ['exec', 't\0'] }),
      text: 'o\0',
    },
  ].flatMap(({ text, ...row }) =>
    [EDITED, madeExecutable(text)]
      .filter((change) => POSIX || change.posixOnly !== true)
      .map((change) => ({ ...row, ...change })),
  );

  describe.each(REFUSED_ROWS)('Given $label and our file $state', (row) => {
    describe('When both tools merge', () => {
      it('Then both refuse and the local change stays', async () => {
        // Arrange
        await buildTwins(pair, row.history);
        row.apply(pair, 'f');
        const sut = mergeTwins;

        // Act
        const result = await sut(pair);

        // Assert
        expect(result.stderr).toContain(localChangesBlock(['f']));
        expect(result.outcome).toBe('WORKING_TREE_DIRTY');
        expect(stagesOf(pair.peer, 'f')).toBe('0');
        expect(onDisk(pair.peer, 'f')).toBe(row.expected);
        expect(twinState(pair.ours)).toEqual(twinState(pair.peer));
      });
    });
  });

  describe.each([
    { label: 'both add one blob at two modes', history: MODE_CLASH, file: 'plain A\n' },
    { label: 'both change a binary file', history: BINARY, file: 'plain o\0' },
    { label: 'they delete the file we change', history: MODIFY_DELETE, file: 'plain B\n' },
  ])('Given $label and the merge kept our edited file', ({ history, file }) => {
    describe('When both tools abort the merge', () => {
      it('Then both put the committed file back and the edit is lost', async () => {
        // Arrange
        await buildTwins(pair, history);
        EDITED.apply(pair, 'f');
        const { outcome } = await mergeTwins(pair);
        const sut = abortTwins;

        // Act
        const result = await sut(pair);

        // Assert
        expect([outcome, result]).toEqual(['conflict', 0]);
        expect(onDisk(pair.peer, 'f')).toBe(file);
        for (const dir of [pair.peer, pair.ours]) {
          expect(runGit(['-C', dir, 'status', '--porcelain'])).toBe('');
        }
        expect(twinState(pair.ours)).toEqual(twinState(pair.peer));
      });
    });
  });

  describe('Given both rename one file apart and an untracked file stands at its old path', () => {
    describe('When both tools abort the merge', () => {
      it('Then both keep it at the stop and delete it at the abort', async () => {
        // Arrange
        const text = '1\n2\n3\n4\n';
        await buildTwins(
          pair,
          withRest({ f: ['plain', text] }, { a: ['plain', text] }, { b: ['plain', text] }),
        );
        EDITED.apply(pair, 'f');
        const stop = await mergeTwins(pair);
        const atStop = [pair.peer, pair.ours].map((dir) => [stagesOf(dir, 'f'), onDisk(dir, 'f')]);
        const sut = abortTwins;

        // Act
        const result = await sut(pair);

        // Assert
        expect(stop).toMatchObject({ exitCode: 1, outcome: 'conflict' });
        expect(atStop).toEqual([
          ['1', EDITED.expected],
          ['1', EDITED.expected],
        ]);
        expect(result).toBe(0);
        expect(onDisk(pair.peer, 'f')).toBeUndefined();
        expect(twinState(pair.ours)).toEqual(twinState(pair.peer));
      });
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)('merge interop — a file hidden by hand at a conflict stop', () => {
  let pair: PeerPair;
  const LINES = '1\n2\n3\n4\n5\n6\n7\n8\n9\n';

  /** `f` conflicts, theirs alone changes `taken`, both change `mixed` apart, and `first` is a second head. */
  const buildHidden = async (): Promise<void> => {
    await buildTwins(
      pair,
      withRest(
        { f: ['plain', 'b\n'], taken: ['plain', 'b\n'], mixed: ['plain', LINES] },
        {
          f: ['plain', 'o\n'],
          taken: ['plain', 'b\n'],
          mixed: ['plain', LINES.replace('1', 'ours')],
        },
        {
          f: ['plain', 't\n'],
          taken: ['plain', 't\n'],
          mixed: ['plain', LINES.replace('9', 'theirs')],
        },
      ),
    );
    inBoth(pair, (dir) => {
      const first = runGit(['-C', dir, 'commit-tree', 'side^^{tree}', '-p', 'side^', '-m', 'f'], {
        env: COMMIT_ENV,
      });
      runGit(['-C', dir, 'update-ref', 'refs/heads/first', first.trim()]);
    });
  };

  beforeEach(async () => {
    pair = await makePeerPair('merge-hidden');
  });

  afterEach(async () => {
    await pair.dispose();
  });

  const ORT = { tool: 'ort', how: { strategy: 'ort' } } as const;
  const SCRIPTED = [
    { tool: 'resolve', how: { strategy: 'resolve' } },
    { tool: 'octopus', how: { strategy: 'octopus', heads: ['first', 'side'] } },
  ] as const;
  const EVERY = [ORT, ...SCRIPTED];
  const EDIT_REST = { file: 'rest', edit: true };
  const ROWS = [
    ...EVERY.map((how) => ({ ...how, ...EDIT_REST, flag: '--skip-worktree', tag: 'S' })),
    ...EVERY.map((how) => ({ ...how, ...EDIT_REST, flag: '--assume-unchanged', tag: 'h' })),
    ...EVERY.map((how) => ({ ...how, file: 'taken', flag: '--skip-worktree', tag: 'S' })),
    ...EVERY.map((how) => ({ ...how, file: 'taken', flag: '--assume-unchanged', tag: 'H' })),
    { ...ORT, file: 'mixed', flag: '--skip-worktree', tag: 'S' },
    ...SCRIPTED.map((how) => ({ ...how, file: 'mixed', flag: '--skip-worktree', tag: 'H' })),
    ...EVERY.map((how) => ({ ...how, file: 'mixed', flag: '--assume-unchanged', tag: 'H' })),
  ].map((row) => ({ edit: false, ...row }));

  describe.each(ROWS)('Given $flag on $file and a conflict elsewhere', (row) => {
    describe(`When both tools merge by ${row.tool}`, () => {
      it('Then both give the file the same index flags, bytes and status', async () => {
        // Arrange
        await buildHidden();
        inBoth(pair, (dir) => {
          // The copied files hold other stat data, and no refresh reaches a path assumed unchanged.
          runGit(['-C', dir, 'update-index', '--refresh']);
          runGit(['-C', dir, 'update-index', row.flag, row.file]);
        });
        if (row.edit) EDITED.apply(pair, row.file);
        const sut = mergeTwins;

        // Act
        const result = await sut(pair, row.how);

        // Assert
        const tags = (dir: string) => runGit(['-C', dir, 'ls-files', '-v']);
        const status = (dir: string) => runGit(['-C', dir, 'status', '--porcelain']);
        expect(result).toMatchObject({ exitCode: 1, outcome: 'conflict' });
        expect(tags(pair.peer).split('\n')).toContain(`${row.tag} ${row.file}`);
        expect(tags(pair.ours)).toBe(tags(pair.peer));
        expect(onDisk(pair.ours, row.file)).toBe(onDisk(pair.peer, row.file));
        expect(status(pair.ours)).toBe(status(pair.peer));
      });
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)('merge interop — the state a conflict stop leaves', () => {
  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('merge-stop-state');
    await buildTwins(
      pair,
      withRest(
        { f: ['plain', 'b\n'] },
        { f: ['plain', 'o\n'] },
        { f: ['plain', 't\n'], n: ['plain', 'n\n'] },
      ),
    );
  });

  afterEach(async () => {
    await pair.dispose();
  });

  const STATE_FILES = ['MERGE_HEAD', 'MERGE_MODE', 'MERGE_MSG', 'SQUASH_MSG'];

  const stateFiles = (dir: string): Readonly<Record<string, string>> =>
    Object.fromEntries(
      STATE_FILES.map((name) => path.join(dir, '.git', name))
        .filter((file) => statSync(file, { throwIfNoEntry: false })?.isFile() === true)
        .map((file) => [path.basename(file), readFileSync(file, 'utf8')]),
    );

  describe.each([
    { message: '' },
    { message: ' \n' },
    { message: 'm  ' },
    { message: 'm\n\n\n' },
    { message: '\n  lead\n\n\n# c' },
  ])('Given a conflict and the message $message', ({ message }) => {
    describe('When both tools merge', () => {
      it('Then both stop on the conflict with the same message', async () => {
        // Arrange
        const sut = mergeTwins;

        // Act
        const result = await sut(pair, { message });

        // Assert
        expect(result).toMatchObject({ exitCode: 1, outcome: 'conflict' });
        expect(stateFiles(pair.peer)['MERGE_MSG']).toBe(`${message}\n\n# Conflicts:\n#\tf\n`);
        expect(stateFiles(pair.ours)).toEqual(stateFiles(pair.peer));
        expect(twinState(pair.ours)).toEqual(twinState(pair.peer));
      });
    });
  });

  describe.each([
    { name: 'MERGE_MSG', squash: false, left: ['MERGE_HEAD', 'MERGE_MODE'] },
    { name: 'MERGE_MODE', squash: false, left: ['MERGE_HEAD'] },
    { name: 'MERGE_MSG', squash: true, left: ['SQUASH_MSG'] },
    { name: 'SQUASH_MSG', squash: true, left: [] },
  ])('Given a directory at $name and a conflict, squashing $squash', ({ name, squash, left }) => {
    describe.each([
      { local: 'a clean work tree', edit: false },
      { local: 'an edit the merge does not touch', edit: true },
    ])('When both tools merge over $local', ({ edit }) => {
      it('Then both fail and keep the conflicted index and the markers', async () => {
        // Arrange
        inBoth(pair, (dir) => mkdirSync(path.join(dir, '.git', name)));
        if (edit) EDITED.apply(pair, 'rest');
        const sut = mergeTwins;

        // Act
        const result = await sut(pair, { squash });

        // Assert
        expect(result).toMatchObject({ exitCode: 128, outcome: 'PERMISSION_DENIED' });
        expect(stagesOf(pair.peer, 'f')).toBe('123');
        expect(onDisk(pair.peer, 'rest')).toBe(edit ? EDITED.expected : 'plain rest\n');
        expect(Object.keys(stateFiles(pair.peer))).toEqual(left);
        expect(Object.keys(stateFiles(pair.ours))).toEqual(left);
        expect(twinState(pair.ours)).toEqual(twinState(pair.peer));
      });
    });
  });

  describe.each([{ name: 'MERGE_MSG' }, { name: 'MERGE_MODE' }])(
    'Given a directory at $name and a conflict of the resolve strategy',
    ({ name }) => {
      describe('When both tools merge', () => {
        it('Then both fail and keep the conflicted index', async () => {
          // Arrange
          inBoth(pair, (dir) => mkdirSync(path.join(dir, '.git', name)));
          const sut = mergeTwins;

          // Act
          const result = await sut(pair, { strategy: 'resolve' });

          // Assert
          expect(result).toMatchObject({ exitCode: 128, outcome: 'PERMISSION_DENIED' });
          expect(stagesOf(pair.peer, 'f')).toBe('123');
          expect(lsStage(pair.ours)).toBe(lsStage(pair.peer));
          expect(stateFiles(pair.ours)).toEqual(stateFiles(pair.peer));
        });
      });
    },
  );
});
