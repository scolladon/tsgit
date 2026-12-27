/**
 * Cross-tool interop — custom merge drivers. Builds the same diverged graph in
 * a canonical-git peer and a tsgit repo with an identical `.gitattributes`
 * `merge=<driver>` mapping + `[merge "<driver>"]` config, runs the merge on both
 * tools, and asserts the resulting commit / index (`git ls-files --stage`) /
 * working tree agree byte-for-byte for: an external driver that resolves cleanly
 * (exit 0), an external driver that conflicts (exit ≠ 0), `-merge` binary
 * take-ours, a `merge=text` no-op, a user driver configured under a built-in name
 * (`text`/`binary`/`union`) overriding the built-in, a selected but driverless
 * section refusing lazily ("lacks command line"), and an absent registration
 * falling back to the built-in text conflict.
 *
 * @proves
 *   surface:        repo.merge.run
 *   bucket:         cross-tool-interop
 *   unique:         custom merge-driver resolution + invocation match git
 *   interopSurface: merge
 */
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createNodeContext } from '../../src/adapters/node/node-adapter.js';
import { stashApply } from '../../src/application/commands/stash.js';
import { errorDataCode } from '../../src/domain/error-data-code.js';
import type { AuthorIdentity } from '../../src/domain/objects/index.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import {
  GIT_AVAILABLE,
  git,
  lsStage,
  makePeerPair,
  type PeerPair,
  runGit,
  runGitEnv,
  tryRunGit,
  tryRunGitWithExit,
} from './interop-helpers.js';
import {
  buildTwins,
  DELETED,
  EDITED,
  entryIn,
  IDENTITY_CONFIG,
  MARKING_DRIVER,
  mergeTwins,
  modeOnlyHistory,
  modeOnlySides,
  onDisk,
  POSIX,
  stagesOf,
  stashTheSide,
  TEXTS,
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

describe.skipIf(!GIT_AVAILABLE)('merge interop — custom merge drivers', () => {
  let pair: PeerPair;
  let repo: Repository;

  beforeEach(async () => {
    pair = await makePeerPair('merge-driver');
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

  const commitBoth = async (message: string, paths: ReadonlyArray<string>): Promise<void> => {
    runGit(['-C', pair.peer, 'add', ...paths]);
    await repo.add(paths);
    runGit(['-C', pair.peer, 'commit', '-q', '-m', message], {
      env: COMMIT_ENV,
    });
    await repo.commit({ message, author: AUTHOR, committer: AUTHOR });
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

  const configureDriverBoth = (driver: string): void => {
    for (const dir of [pair.peer, pair.ours]) {
      runGit(['-C', dir, 'config', 'merge.custom.driver', driver]);
    }
  };

  const stageOf = (dir: string): string => lsStage(dir);
  const headOf = (dir: string): string => runGit(['-C', dir, 'rev-parse', 'HEAD']).trim();
  const read = (dir: string, rel: string): Promise<string> => readFile(path.join(dir, rel), 'utf8');

  /** Diverge data.txt: base, theirs, ours each whole-file-different (built-in would conflict). */
  const setupDiverged = async (attributes: string, driver?: string): Promise<void> => {
    if (driver !== undefined) configureDriverBoth(driver);
    await writeBoth('.gitattributes', attributes);
    await writeBoth('data.txt', 'base\n');
    await commitBoth('base', ['.gitattributes', 'data.txt']);
    await branchBoth('theirs');
    await writeBoth('data.txt', 'theirs\n');
    await commitBoth('theirs', ['data.txt']);
    await checkoutBoth('main');
    await writeBoth('data.txt', 'ours\n');
    await commitBoth('ours', ['data.txt']);
    // Fresh ctx so the merge reads the driver config written above.
    await repo.dispose();
    repo = await openRepository({ cwd: pair.ours });
  };

  describe('Given an external driver that resolves cleanly (exit 0)', () => {
    describe('When merging on both tools', () => {
      it('Then the driver output lands and the commit/index/worktree match git', async () => {
        // Arrange — driver takes theirs (`cp %B %A`); built-in would conflict.
        await setupDiverged('data.txt merge=custom\n', 'cp %B %A');

        // Act
        runGit(['-C', pair.peer, 'merge', '--no-ff', '-m', 'm', 'theirs'], {
          env: COMMIT_ENV,
        });
        const result = await repo.merge.run({
          rev: 'theirs',
          message: 'm',
          author: AUTHOR,
          committer: AUTHOR,
        });

        // Assert
        expect(result.kind).toBe('merge');
        expect(headOf(pair.ours)).toBe(headOf(pair.peer));
        expect(stageOf(pair.ours)).toBe(stageOf(pair.peer));
        expect(await read(pair.ours, 'data.txt')).toBe('theirs\n');
      });
    });
  });

  describe('Given an external driver and a side that only renormalizes its line endings', () => {
    describe('When merging with -X renormalize on both tools', () => {
      it('Then the driver receives the normalized bytes of all three sides, as under git', async () => {
        // Arrange — base and ours keep CRLF, theirs adds `text=auto` to the mapping and edits line 1 in LF.
        configureDriverBoth('cat %O %A %B > driver-input.txt');
        await writeBoth('.gitattributes', 'data.txt merge=custom\n');
        await writeBoth('data.txt', 'a\r\nb\r\nc\r\n');
        await commitBoth('base', ['.gitattributes', 'data.txt']);
        await branchBoth('theirs');
        await writeBoth('.gitattributes', 'data.txt text=auto merge=custom\n');
        await writeBoth('data.txt', 'A\nb\nc\n');
        await commitBoth('theirs', ['.gitattributes', 'data.txt']);
        await checkoutBoth('main');
        await writeBoth('data.txt', 'a\r\nb\r\nC\r\n');
        await commitBoth('ours', ['data.txt']);
        await repo.dispose();
        repo = await openRepository({ cwd: pair.ours });

        // Act
        runGit(['-C', pair.peer, 'merge', '--no-ff', '-X', 'renormalize', '-m', 'm', 'theirs'], {
          env: COMMIT_ENV,
        });
        await repo.merge.run({
          rev: 'theirs',
          message: 'm',
          strategyOptions: ['renormalize'],
          author: AUTHOR,
          committer: AUTHOR,
        });

        // Assert
        const received = await read(pair.peer, 'driver-input.txt');
        expect(received).toBe('a\nb\nc\na\nb\nC\nA\nb\nc\n');
        expect(await read(pair.ours, 'driver-input.txt')).toBe(received);
        expect(stageOf(pair.ours)).toBe(stageOf(pair.peer));
      });
    });
  });

  describe.skipIf(process.platform === 'win32')(
    'Given a driver recording its arguments and a path holding a space and a semicolon',
    () => {
      describe('When merging on both tools', () => {
        it('Then the path and labels reach the driver as single words and nothing else runs', async () => {
          // Arrange
          const file = 'a b;touch PWNED';
          configureDriverBoth("printf '[%%s]\\n' %P %X %Y %S > argv.txt; exit 1");
          await writeBoth('.gitattributes', '* merge=custom\n');
          await writeBoth(file, 'base\n');
          await commitBoth('base', ['.gitattributes', file]);
          await branchBoth('theirs');
          await writeBoth(file, 'theirs\n');
          await commitBoth('theirs', [file]);
          await checkoutBoth('main');
          await writeBoth(file, 'ours\n');
          await commitBoth('ours', [file]);
          await repo.dispose();
          repo = await openRepository({ cwd: pair.ours });
          const sut = repo.merge.run;

          // Act
          tryRunGit(['-C', pair.peer, 'merge', '--no-ff', '-m', 'm', 'theirs'], {
            env: COMMIT_ENV,
          });
          await sut({ rev: 'theirs', message: 'm', author: AUTHOR, committer: AUTHOR });

          // Assert
          const received = await read(pair.peer, 'argv.txt');
          expect(received.split('\n')[0]).toBe(`[${file}]`);
          expect(await read(pair.ours, 'argv.txt')).toBe(received);
          expect(existsSync(path.join(pair.peer, 'PWNED'))).toBe(false);
          expect(existsSync(path.join(pair.ours, 'PWNED'))).toBe(false);
        });
      });
    },
  );

  describe.skipIf(process.platform === 'win32')(
    'Given repositories under a directory whose name holds a space',
    () => {
      beforeEach(async () => {
        await repo.dispose();
        await pair.dispose();
        const parent = await mkdtemp(path.join(os.tmpdir(), 'tsgit-interop-with space-'));
        pair = {
          peer: path.join(parent, 'peer'),
          ours: path.join(parent, 'ours'),
          dispose: () => rm(parent, { recursive: true, force: true }),
        };
        await mkdir(pair.ours, { recursive: true });
        runGit(['init', '-q', '-b', 'main', pair.peer]);
        repo = await openRepository({ cwd: pair.ours });
        await repo.init();
      });

      const diverge = async (): Promise<void> => {
        await writeBoth('.gitattributes', '* merge=custom\n');
        await writeBoth('f', '1\nO\n3\n');
        await commitBoth('base', ['.gitattributes', 'f']);
        await branchBoth('theirs');
        await writeBoth('f', '1\nT\n3\n');
        await commitBoth('theirs', ['f']);
        await checkoutBoth('main');
        await writeBoth('f', '1\nA\n3\n');
        await commitBoth('ours', ['f']);
        await repo.dispose();
        repo = await openRepository({ cwd: pair.ours });
      };

      const mergeBoth = async (): Promise<void> => {
        tryRunGit(['-C', pair.peer, 'merge', '--no-ff', '-m', 'm', 'theirs'], {
          env: COMMIT_ENV,
        });
        await repo.merge.run({ rev: 'theirs', message: 'm', author: AUTHOR, committer: AUTHOR });
      };

      describe('When a driver copies theirs onto the output file', () => {
        it('Then both tools merge cleanly with theirs', async () => {
          // Arrange
          configureDriverBoth('cp %B %A');
          await diverge();

          // Act
          await mergeBoth();

          // Assert
          expect(await read(pair.peer, 'f')).toBe('1\nT\n3\n');
          expect(await read(pair.ours, 'f')).toBe('1\nT\n3\n');
          expect(stageOf(pair.ours)).toBe(stageOf(pair.peer));
        });
      });

      describe('When a driver records its arguments', () => {
        it('Then each tool hands it three relative temp-file names', async () => {
          // Arrange
          configureDriverBoth("printf '[%%s]\\n' %O %A %B > argv.txt; exit 1");
          await diverge();

          // Act
          await mergeBoth();

          // Assert
          const tempName = /^\[\.merge_file_[A-Za-z0-9]{6}\]$/;
          for (const dir of [pair.peer, pair.ours]) {
            const words = (await read(dir, 'argv.txt')).trimEnd().split('\n');
            expect(words).toHaveLength(3);
            for (const word of words) expect(word).toMatch(tempName);
          }
        });
      });
    },
  );

  describe('Given an external driver that conflicts (exit ≠ 0)', () => {
    describe('When merging on both tools', () => {
      it('Then both leave the driver output + stage 1/2/3 index, matching git', async () => {
        // Arrange — driver writes theirs then exits non-zero (no `;`/`#`, so git
        // stores the command unquoted and both tools read it identically).
        await setupDiverged('data.txt merge=custom\n', 'cp %B %A && false');

        // Act — git's merge exits non-zero (conflict); tsgit returns a conflict.
        const peerMerge = tryRunGit(['-C', pair.peer, 'merge', '--no-ff', '-m', 'm', 'theirs'], {
          env: COMMIT_ENV,
        });
        const result = await repo.merge.run({ rev: 'theirs', message: 'm', author: AUTHOR });

        // Assert
        expect(peerMerge.ok).toBe(false);
        expect(result.kind).toBe('conflict');
        expect(headOf(pair.ours)).toBe(headOf(pair.peer));
        expect(stageOf(pair.ours)).toBe(stageOf(pair.peer));
        expect(await read(pair.ours, 'data.txt')).toBe('theirs\n');
      });
    });
  });

  describe('Given a `-merge` (binary) attribute', () => {
    describe('When both sides change the file', () => {
      it('Then both take ours and record a stage 1/2/3 conflict, matching git', async () => {
        // Arrange — `-merge` forces a take-ours conflict, no driver needed.
        await setupDiverged('data.txt -merge\n');

        // Act
        const peerMerge = tryRunGit(['-C', pair.peer, 'merge', '--no-ff', '-m', 'm', 'theirs'], {
          env: COMMIT_ENV,
        });
        const result = await repo.merge.run({ rev: 'theirs', message: 'm', author: AUTHOR });

        // Assert
        expect(peerMerge.ok).toBe(false);
        expect(result.kind).toBe('conflict');
        expect(stageOf(pair.ours)).toBe(stageOf(pair.peer));
        expect(await read(pair.ours, 'data.txt')).toBe('ours\n');
      });
    });
  });

  describe('Given a `merge=union` attribute on an overlapping change', () => {
    describe('When both sides change the same line', () => {
      it('Then both concatenate the two sides with no markers, matching git', async () => {
        // Arrange — ours and theirs overlap on the middle line (built-in would conflict);
        // union resolves cleanly by keeping both sides between the shared edges.
        await writeBoth('.gitattributes', 'file.txt merge=union\n');
        await writeBoth('file.txt', 'a\nb\nc\n');
        await commitBoth('base', ['.gitattributes', 'file.txt']);
        await branchBoth('theirs');
        await writeBoth('file.txt', 'a\nY\nc\n');
        await commitBoth('theirs', ['file.txt']);
        await checkoutBoth('main');
        await writeBoth('file.txt', 'a\nX\nc\n');
        await commitBoth('ours', ['file.txt']);

        // Act
        runGit(['-C', pair.peer, 'merge', '--no-ff', '-m', 'm', 'theirs'], {
          env: COMMIT_ENV,
        });
        const result = await repo.merge.run({
          rev: 'theirs',
          message: 'm',
          author: AUTHOR,
          committer: AUTHOR,
        });

        // Assert
        expect(result.kind).toBe('merge');
        expect(headOf(pair.ours)).toBe(headOf(pair.peer));
        expect(stageOf(pair.ours)).toBe(stageOf(pair.peer));
        expect(await read(pair.ours, 'file.txt')).toBe(await read(pair.peer, 'file.txt'));
        expect(await read(pair.ours, 'file.txt')).toBe('a\nX\nY\nc\n');
      });
    });
  });

  const BUILTIN_OVERRIDE_MATRIX: ReadonlyArray<{
    label: 'text' | 'binary' | 'union';
  }> = [{ label: 'text' }, { label: 'binary' }, { label: 'union' }];

  describe('Given a configured driver on a built-in merge-driver name', () => {
    describe('When merging on both tools', () => {
      it.each(BUILTIN_OVERRIDE_MATRIX)(
        'Then the configured driver overrides the built-in $label merge, matching git',
        async ({ label: builtinName }) => {
          // Arrange — driver takes theirs (`cp %B %A`); the built-in driver
          // would otherwise conflict / take ours / concatenate instead.
          for (const dir of [pair.peer, pair.ours]) {
            runGit(['-C', dir, 'config', `merge.${builtinName}.driver`, 'cp %B %A']);
          }
          await setupDiverged(`data.txt merge=${builtinName}\n`);

          // Act
          runGit(['-C', pair.peer, 'merge', '--no-ff', '-m', 'm', 'theirs'], {
            env: COMMIT_ENV,
          });
          const result = await repo.merge.run({
            rev: 'theirs',
            message: 'm',
            author: AUTHOR,
            committer: AUTHOR,
          });

          // Assert
          expect(result.kind).toBe('merge');
          expect(headOf(pair.ours)).toBe(headOf(pair.peer));
          expect(stageOf(pair.ours)).toBe(stageOf(pair.peer));
          expect(await read(pair.ours, 'data.txt')).toBe('theirs\n');
        },
      );
    });
  });

  describe('Given a `merge=text` attribute on non-overlapping edits', () => {
    describe('When the clean built-in merge runs on both tools', () => {
      it('Then it merges like a plain text merge and matches git', async () => {
        // Arrange — explicit text driver; disjoint edits merge cleanly.
        await writeBoth('.gitattributes', 'file.txt merge=text\n');
        await writeBoth('file.txt', 'line1\nline2\nline3\n');
        await commitBoth('base', ['.gitattributes', 'file.txt']);
        await branchBoth('theirs');
        await writeBoth('file.txt', 'line1\nline2\nTHEIRS\n');
        await commitBoth('theirs', ['file.txt']);
        await checkoutBoth('main');
        await writeBoth('file.txt', 'OURS\nline2\nline3\n');
        await commitBoth('ours', ['file.txt']);

        // Act
        runGit(['-C', pair.peer, 'merge', '--no-ff', '-m', 'm', 'theirs'], {
          env: COMMIT_ENV,
        });
        const result = await repo.merge.run({
          rev: 'theirs',
          message: 'm',
          author: AUTHOR,
          committer: AUTHOR,
        });

        // Assert
        expect(result.kind).toBe('merge');
        expect(headOf(pair.ours)).toBe(headOf(pair.peer));
        expect(stageOf(pair.ours)).toBe(stageOf(pair.peer));
        expect(await read(pair.ours, 'file.txt')).toBe('OURS\nline2\nTHEIRS\n');
      });
    });
  });

  describe('Given a selected merge driver that is registered but has no `driver` command', () => {
    describe('When both sides change the file differently', () => {
      it('Then both refuse lazily with "lacks command line", leaving ours and a clean index', async () => {
        // Arrange — `merge.x.name` is set (registers the section) but no `merge.x.driver`.
        for (const dir of [pair.peer, pair.ours]) {
          runGit(['-C', dir, 'config', 'merge.x.name', 'x']);
        }
        await setupDiverged('data.txt merge=x\n');

        // Act
        const peerMerge = tryRunGit(['-C', pair.peer, 'merge', '--no-ff', '-m', 'm', 'theirs'], {
          env: COMMIT_ENV,
        });
        let tsgitError: { data?: { code?: string; name?: string } } | undefined;
        try {
          await repo.merge.run({ rev: 'theirs', message: 'm', author: AUTHOR, committer: AUTHOR });
        } catch (err) {
          tsgitError = err as { data?: { code?: string; name?: string } };
        }

        // Assert
        expect(peerMerge.ok).toBe(false);
        expect(peerMerge.stderr).toContain('custom merge driver x lacks command line.');
        expect(tsgitError?.data?.code).toBe('MERGE_DRIVER_MISSING_COMMAND');
        expect(tsgitError?.data?.name).toBe('x');
        expect(await read(pair.ours, 'data.txt')).toBe('ours\n');
        expect(await read(pair.peer, 'data.txt')).toBe('ours\n');
        expect(stageOf(pair.ours)).toBe(stageOf(pair.peer));
        expect(stageOf(pair.ours)).not.toMatch(/ [1-3]\t/);
      });
    });
  });

  describe('Given an empty/absent driver registration for a `merge=<name>` attribute', () => {
    describe('When both sides change the file differently', () => {
      it('Then both fall back to the built-in text conflict identically', async () => {
        // Arrange — `merge=x` with no `merge.x.*` key configured on either tool.
        await setupDiverged('data.txt merge=x\n');

        // Act
        const peerMerge = tryRunGit(['-C', pair.peer, 'merge', '--no-ff', '-m', 'm', 'theirs'], {
          env: COMMIT_ENV,
        });
        const result = await repo.merge.run({ rev: 'theirs', message: 'm', author: AUTHOR });

        // Assert
        expect(peerMerge.ok).toBe(false);
        expect(result.kind).toBe('conflict');
        expect(stageOf(pair.ours)).toBe(stageOf(pair.peer));
        expect(await read(pair.ours, 'data.txt')).toBe(await read(pair.peer, 'data.txt'));
      });
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)('merge interop — a driver the modes and blobs leave unused', () => {
  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('merge-driver-mode-only');
  });

  afterEach(async () => {
    await pair.dispose();
  });

  describe.each([
    { attributes: 'f merge=custom', kind: 'text' },
    { attributes: 'f merge=custom', kind: 'binary' },
    { attributes: 'f -merge', kind: 'text' },
    { attributes: 'f -merge', kind: 'binary' },
    { attributes: 'f merge=binary', kind: 'text' },
    { attributes: 'f merge=binary', kind: 'binary' },
    { attributes: 'f merge=nameless', kind: 'text' },
    { attributes: 'f merge=nameless', kind: 'binary' },
  ] as const)('Given a $kind file under the attributes "$attributes"', ({ attributes, kind }) => {
    const texts = TEXTS[kind];

    describe.each(modeOnlySides('they'))('When $who', (sides) => {
      it('Then both tools commit the new content as an executable and run no driver', async () => {
        // Arrange
        await buildTwins(pair, modeOnlyHistory(sides, texts, attributes), [
          ['merge.custom.driver', MARKING_DRIVER],
          ['merge.nameless.name', 'a section with no driver'],
        ]);
        const sut = mergeTwins;

        // Act
        const result = await sut(pair);

        // Assert
        expect(result).toMatchObject({ exitCode: 0, outcome: 'merge' });
        expect(entryIn(pair.peer, 'HEAD', 'f')).toMatch(/^100755 /);
        expect(onDisk(pair.peer, 'f')).toBe(`${POSIX ? 'exec' : 'plain'} ${texts.B}`);
        expect(onDisk(pair.peer, 'ran.txt')).toBeUndefined();
        expect(twinState(pair.ours)).toEqual(twinState(pair.peer));
      });
    });
  });

  describe.each([
    { who: 'we add it as an executable', us: 'exec', them: 'plain' },
    { who: 'they add it as an executable', us: 'plain', them: 'exec' },
  ] as const)('Given both add one blob under a driver and $who', ({ us, them }) => {
    describe.each(['text', 'binary'] as const)('When both tools merge it as %s', (kind) => {
      it('Then both stop on the modes with the blob kept and run no driver', async () => {
        // Arrange
        const text = TEXTS[kind].A;
        await buildTwins(
          pair,
          withRest({}, { f: [us, text] }, { f: [them, text] }, 'f merge=custom'),
          [['merge.custom.driver', MARKING_DRIVER]],
        );
        const sut = mergeTwins;

        // Act
        const result = await sut(pair);

        // Assert
        expect(result).toMatchObject({ exitCode: 1, outcome: 'conflict' });
        expect(stagesOf(pair.peer, 'f')).toBe('23');
        expect(entryIn(pair.peer, 'AUTO_MERGE', 'f')).toBe(entryIn(pair.peer, 'HEAD', 'f'));
        expect(onDisk(pair.peer, 'f')).toBe(`${POSIX ? us : 'plain'} ${text}`);
        expect(onDisk(pair.peer, 'ran.txt')).toBeUndefined();
        expect(twinState(pair.ours)).toEqual(twinState(pair.peer));
      });
    });
  });

  describe.each([
    { who: 'we also change the mode', us: 'exec', them: 'plain' },
    { who: 'they also change the mode', us: 'plain', them: 'exec' },
  ] as const)('Given both change the content apart under a driver and $who', ({ us, them }) => {
    describe('When both tools merge', () => {
      it('Then both run the driver and commit its output as an executable', async () => {
        // Arrange
        await buildTwins(
          pair,
          withRest(
            { f: ['plain', TEXTS.text.A] },
            { f: [us, TEXTS.text.B] },
            { f: [them, TEXTS.text.C] },
            'f merge=custom',
          ),
          [['merge.custom.driver', MARKING_DRIVER]],
        );
        const sut = mergeTwins;

        // Act
        const result = await sut(pair);

        // Assert
        expect(result).toMatchObject({ exitCode: 0, outcome: 'merge' });
        expect(entryIn(pair.peer, 'HEAD', 'f')).toMatch(/^100755 /);
        expect(onDisk(pair.peer, 'f')).toBe(`${POSIX ? 'exec' : 'plain'} driven\n`);
        expect(onDisk(pair.peer, 'ran.txt')).toBe('plain ran\n');
        expect(twinState(pair.ours)).toEqual(twinState(pair.peer));
      });
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)('merge interop — local changes under a conflicting driver', () => {
  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('merge-driver-held');
  });

  afterEach(async () => {
    await pair.dispose();
  });

  const buildDriven = (driver: string): Promise<void> =>
    buildTwins(
      pair,
      withRest(
        { f: ['plain', 'b\n'] },
        { f: ['plain', 'o\n'] },
        { f: ['plain', 't\n'] },
        'f merge=custom',
      ),
      [['merge.custom.driver', driver]],
    );

  describe.each([EDITED, DELETED])(
    'Given a driver leaving our bytes and our file $state',
    (change) => {
      describe('When both tools merge', () => {
        it('Then both stop on the conflict and leave the file as it stands', async () => {
          // Arrange
          await buildDriven('echo ran >> ran.txt; exit 1');
          change.apply(pair, 'f');
          const sut = mergeTwins;

          // Act
          const result = await sut(pair);

          // Assert
          expect(result).toMatchObject({ exitCode: 1, outcome: 'conflict' });
          expect(stagesOf(pair.peer, 'f')).toBe('123');
          expect(entryIn(pair.peer, 'AUTO_MERGE', 'f')).toBe(entryIn(pair.peer, 'HEAD', 'f'));
          expect(onDisk(pair.peer, 'f')).toBe(change.expected);
          expect(onDisk(pair.peer, 'ran.txt')).toBe('plain ran\n');
          expect(twinState(pair.ours)).toEqual(twinState(pair.peer));
        });
      });
    },
  );

  describe('Given a driver leaving bytes of its own and our file edited', () => {
    describe('When both tools merge', () => {
      it('Then both refuse and the edit stays', async () => {
        // Arrange
        await buildDriven(`${MARKING_DRIVER}; exit 1`);
        EDITED.apply(pair, 'f');
        const sut = mergeTwins;

        // Act
        const result = await sut(pair);

        // Assert
        expect(result.stderr).toContain('would be overwritten by merge:\n\tf\n');
        expect(result.outcome).toBe('WORKING_TREE_DIRTY');
        expect(stagesOf(pair.peer, 'f')).toBe('0');
        expect(onDisk(pair.peer, 'f')).toBe(EDITED.expected);
        expect(twinState(pair.ours)).toEqual(twinState(pair.peer));
      });
    });
  });
});

describe.skipIf(!GIT_AVAILABLE)('merge interop — a driver that leaves no output', () => {
  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('merge-driver-no-output');
  });

  afterEach(async () => {
    await pair.dispose();
  });

  const DRIVERS = [
    { exits: 'exit 0', driver: 'rm %A' },
    { exits: 'exit 1', driver: 'rm %A; exit 1' },
  ] as const;

  const drivenHistory = withRest(
    { f: ['plain', 'O\n'] },
    { f: ['plain', 'A\n'] },
    { f: ['plain', 'T\n'] },
    'f merge=custom',
  );

  /** What a failed pick or apply may leave behind, beyond what `twinState` reads. */
  const leftovers = (dir: string) => ({
    state: readdirSync(path.join(dir, '.git')).filter((name) => STATE_NAMES.has(name)),
    stashes: git(dir, 'stash', 'list'),
  });

  /**
   * Every file of `rebase-merge/` with its bytes, plus `REBASE_HEAD` and HEAD. A commit the rebase
   * itself made is named `<new>`: the two tools stamp their own committer date on it.
   */
  const rebaseStateOf = (dir: string, known: ReadonlySet<string>) => {
    const at = path.join(dir, '.git', 'rebase-merge');
    const read = (file: string): string | undefined =>
      existsSync(file)
        ? readFileSync(file, 'utf8').replace(/\b[0-9a-f]{40}\b/g, (id) =>
            known.has(id) ? id : '<new>',
          )
        : undefined;
    return {
      head: git(dir, 'rev-parse', 'HEAD').replace(/\b[0-9a-f]{40}\b/g, (id) =>
        known.has(id) ? id : '<new>',
      ),
      rebaseHead: read(path.join(dir, '.git', 'REBASE_HEAD')),
      files: existsSync(at)
        ? Object.fromEntries(
            readdirSync(at)
              .sort()
              .map((name) => [name, read(path.join(at, name))]),
          )
        : undefined,
    };
  };

  /** The commits both twins hold before the rebase runs. */
  const knownCommits = (): ReadonlySet<string> =>
    new Set(git(pair.peer, 'rev-list', '--all').split('\n'));

  const STATE_NAMES: ReadonlySet<string> = new Set([
    'CHERRY_PICK_HEAD',
    'MERGE_HEAD',
    'REBASE_HEAD',
    'rebase-merge',
    'sequencer',
  ]);

  const failureOf = (run: () => Promise<unknown>): Promise<string | undefined> =>
    run().then(
      () => undefined,
      (error: unknown) => errorDataCode(error),
    );

  /** A history whose two bases both changed `f`, so the virtual base merges them under the driver. */
  const buildCrissCross = async (driver: string): Promise<void> => {
    const { peer } = pair;
    const at = (...args: string[]): string => git(peer, ...args);
    const commit = (text: string): void => {
      writeFileSync(path.join(peer, 'f'), `${text}\n`);
      at('commit', '-q', '-a', '-m', text);
    };
    runGit(['init', '-q', '-b', 'main', peer]);
    for (const [key, value] of IDENTITY_CONFIG) at('config', key, value);
    writeFileSync(path.join(peer, '.gitattributes'), 'f merge=custom\n');
    writeFileSync(path.join(peer, 'f'), 'O\n');
    at('add', '.');
    at('commit', '-q', '-m', 'base');
    at('checkout', '-q', '-b', 'side');
    commit('Y1');
    at('checkout', '-q', 'main');
    commit('X1');
    at('branch', 'x1');
    at('merge', '-q', '-s', 'ours', 'side', '-m', 'X2');
    at('checkout', '-q', 'side');
    at('merge', '-q', '-s', 'ours', 'x1', '-m', 'Y2');
    commit('Y3');
    at('checkout', '-q', 'main');
    commit('X3');
    at('config', 'merge.custom.driver', driver);
    await cp(peer, pair.ours, { recursive: true });
  };

  /** `topic` merges two branches that both changed `f`; `main` moved on, so `rebase -r` recreates the merge. */
  const buildMergeLine = async (driver: string): Promise<void> => {
    const { peer } = pair;
    const at = (...args: string[]): string => git(peer, ...args);
    const edit = (file: string, text: string): void => {
      writeFileSync(path.join(peer, file), `${text}\n`);
      at('add', file);
      runGit(['-C', peer, 'commit', '-q', '-m', text], { env: COMMIT_ENV });
    };
    runGit(['init', '-q', '-b', 'main', peer]);
    for (const [key, value] of IDENTITY_CONFIG) at('config', key, value);
    writeFileSync(path.join(peer, '.gitattributes'), 'f merge=custom\n');
    writeFileSync(path.join(peer, 'f'), 'O\n');
    at('add', '.');
    runGit(['-C', peer, 'commit', '-q', '-m', 'base'], { env: COMMIT_ENV });
    at('checkout', '-q', '-b', 'topic');
    edit('f', 'A');
    at('checkout', '-q', '-b', 'other', 'main');
    edit('f', 'B');
    at('checkout', '-q', 'topic');
    at('config', 'merge.custom.driver', 'echo R > %A');
    runGit(['-C', peer, 'merge', '-q', 'other', '-m', 'mc'], { env: COMMIT_ENV });
    at('checkout', '-q', 'main');
    edit('m', 'M');
    at('checkout', '-q', 'topic');
    at('config', 'merge.custom.driver', driver);
    await cp(peer, pair.ours, { recursive: true });
  };

  const CAN_DENY_READS = POSIX && process.getuid?.() !== 0;

  describe.skipIf(!CAN_DENY_READS)('Given a driver that makes %A unreadable', () => {
    const driver = 'chmod 000 %A';

    describe('When both tools merge', () => {
      it('Then both fail the strategy and leave HEAD, the index and the work tree alone', async () => {
        // Arrange
        await buildTwins(pair, drivenHistory, [['merge.custom.driver', driver]]);
        const before = twinState(pair.peer);
        const sut = mergeTwins;

        // Act
        const result = await sut(pair);

        // Assert
        expect(result).toMatchObject({ exitCode: 2, outcome: 'MERGE_STRATEGY_FAILED' });
        expect(result.stderr).toContain('Merge with strategy ort failed.');
        expect(twinState(pair.peer)).toEqual(before);
        expect(twinState(pair.ours)).toEqual(before);
      });
    });

    describe('When both tools rebase the side onto main', () => {
      it('Then both stop with the pick rescheduled and the same rebase state', async () => {
        // Arrange
        await buildTwins(pair, drivenHistory, [
          ['merge.custom.driver', driver],
          ...IDENTITY_CONFIG,
        ]);
        for (const dir of [pair.peer, pair.ours]) git(dir, 'checkout', '-q', 'side');
        const known = knownCommits();
        const repo = await openRepository({ cwd: pair.ours });
        const sut = repo.rebase;

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'rebase', 'main']);
        const outcome = await failureOf(() => sut.run({ upstream: 'main' }));
        await repo.dispose();

        // Assert
        expect(gitRun.exitCode).toBe(1);
        expect(outcome).toBe('MERGE_STRATEGY_FAILED');
        expect(rebaseStateOf(pair.ours, known)).toEqual(rebaseStateOf(pair.peer, known));
        expect(rebaseStateOf(pair.peer, known).files).toBeDefined();
      });
    });
  });

  describe.each(DRIVERS)('Given a driver that removes %A and leaves with $exits', ({ driver }) => {
    describe('When both tools merge', () => {
      it('Then both fail the strategy and leave HEAD, the index and the work tree alone', async () => {
        // Arrange
        await buildTwins(pair, drivenHistory, [['merge.custom.driver', driver]]);
        const before = twinState(pair.peer);
        const sut = mergeTwins;

        // Act
        const result = await sut(pair);

        // Assert
        expect(result).toMatchObject({ exitCode: 2, outcome: 'MERGE_STRATEGY_FAILED' });
        expect(result.stderr).toContain('Merge with strategy ort failed.');
        expect(twinState(pair.peer)).toEqual(before);
        expect(twinState(pair.ours)).toEqual(before);
      });
    });

    describe('When both tools merge with the ort strategy then the recursive one', () => {
      it('Then both try the next strategy and fail when none handles the merge', async () => {
        // Arrange
        await buildTwins(pair, drivenHistory, [['merge.custom.driver', driver]]);
        const before = twinState(pair.peer);
        const repo = await openRepository({ cwd: pair.ours });
        const sut = repo.merge;

        // Act
        const gitRun = tryRunGitWithExit([
          '-C',
          pair.peer,
          'merge',
          '-s',
          'ort',
          '-s',
          'recursive',
          'side',
        ]);
        const outcome = await failureOf(() =>
          sut.run({ rev: 'side', strategy: ['ort', 'recursive'], author: AUTHOR }),
        );
        await repo.dispose();

        // Assert
        expect(gitRun.exitCode).toBe(2);
        expect(gitRun.stderr).toContain('No merge strategy handled the merge.');
        expect(outcome).toBe('NO_MERGE_STRATEGY_HANDLED');
        expect(twinState(pair.peer)).toEqual(before);
        expect(twinState(pair.ours)).toEqual(before);
      });
    });

    describe('When both tools merge across a criss-cross whose virtual base runs the driver', () => {
      it('Then both fail the strategy and leave HEAD, the index and the work tree alone', async () => {
        // Arrange
        await buildCrissCross(driver);
        const before = twinState(pair.peer);
        const sut = mergeTwins;

        // Act
        const result = await sut(pair);

        // Assert
        expect(result).toMatchObject({ exitCode: 2, outcome: 'MERGE_STRATEGY_FAILED' });
        expect(twinState(pair.peer)).toEqual(before);
        expect(twinState(pair.ours)).toEqual(before);
      });
    });

    describe('When both tools cherry-pick the side', () => {
      it('Then both refuse and leave HEAD, the index, the work tree and the state alone', async () => {
        // Arrange
        await buildTwins(pair, drivenHistory, [
          ['merge.custom.driver', driver],
          ...IDENTITY_CONFIG,
        ]);
        const before = { ...twinState(pair.peer), ...leftovers(pair.peer) };
        const repo = await openRepository({ cwd: pair.ours });
        const sut = repo.cherryPick;

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'cherry-pick', 'side']);
        const outcome = await failureOf(() => sut.run({ commits: ['side'] }));
        await repo.dispose();

        // Assert
        expect(gitRun.exitCode).toBe(128);
        expect(gitRun.stderr).toContain('failed to execute internal merge for f');
        expect(outcome).toBe('MERGE_STRATEGY_FAILED');
        expect({ ...twinState(pair.peer), ...leftovers(pair.peer) }).toEqual(before);
        expect({ ...twinState(pair.ours), ...leftovers(pair.ours) }).toEqual(before);
      });
    });

    describe('When both tools cherry-pick a clean commit and then the side', () => {
      const pickBoth = async (): Promise<{ gitExit: number; outcome: string | undefined }> => {
        await buildTwins(pair, drivenHistory, [
          ['merge.custom.driver', driver],
          ...IDENTITY_CONFIG,
        ]);
        for (const dir of [pair.peer, pair.ours]) {
          git(dir, 'checkout', '-q', '-b', 'first', 'main');
          writeFileSync(path.join(dir, 'g'), 'g\n');
          git(dir, 'add', 'g');
          runGit(['-C', dir, 'commit', '-q', '-m', 'first'], { env: COMMIT_ENV });
          git(dir, 'checkout', '-q', 'main');
        }
        const repo = await openRepository({ cwd: pair.ours });
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'cherry-pick', 'first', 'side'], {
          env: COMMIT_ENV,
        });
        const outcome = await failureOf(() => repo.cherryPick.run({ commits: ['first', 'side'] }));
        await repo.dispose();
        return { gitExit: gitRun.exitCode, outcome };
      };

      /**
       * The sequencer files, with the commit the first pick made named `<HEAD>` and the todo's
       * oids cut to the 7 characters git writes — tsgit writes them in full, which git re-resolves.
       */
      const sequencerOf = (dir: string) => {
        const head = git(dir, 'rev-parse', 'HEAD').trim();
        const at = path.join(dir, '.git', 'sequencer');
        return {
          picked: git(dir, 'log', '--format=%s %P', '-2'),
          cherryPickHead: existsSync(path.join(dir, '.git', 'CHERRY_PICK_HEAD')),
          files: Object.fromEntries(
            readdirSync(at)
              .sort()
              .map((name) => [
                name,
                readFileSync(path.join(at, name), 'utf8')
                  .replaceAll(head, '<HEAD>')
                  .replace(/\b([0-9a-f]{7})[0-9a-f]{33}\b/g, '$1'),
              ]),
          ),
        };
      };

      it('Then both stop on the second pick with the sequencer rescheduled as git leaves it', async () => {
        // Arrange
        const sut = pickBoth;

        // Act
        const result = await sut();

        // Assert
        expect(result).toEqual({ gitExit: 128, outcome: 'MERGE_STRATEGY_FAILED' });
        expect(sequencerOf(pair.ours)).toEqual(sequencerOf(pair.peer));
        expect(Object.keys(sequencerOf(pair.peer).files)).toContain('todo');
        expect(twinState(pair.ours).files).toEqual(twinState(pair.peer).files);
      });

      it('Then --abort restores the original HEAD in both', async () => {
        // Arrange
        await pickBoth();
        const repo = await openRepository({ cwd: pair.ours });
        const sut = repo.cherryPick;

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'cherry-pick', '--abort']);
        await sut.abort();
        await repo.dispose();

        // Assert
        expect(gitRun.exitCode).toBe(0);
        expect({ ...twinState(pair.ours), ...leftovers(pair.ours) }).toEqual({
          ...twinState(pair.peer),
          ...leftovers(pair.peer),
        });
      });

      it('Then both drop the failed pick and finish with the same state, as git leaves it', async () => {
        // Arrange
        await pickBoth();
        for (const dir of [pair.peer, pair.ours]) {
          git(dir, 'config', 'merge.custom.driver', 'cp %B %A');
        }
        const repo = await openRepository({ cwd: pair.ours });
        const sut = repo.cherryPick;

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'cherry-pick', '--continue']);
        const result = await sut.continue();
        await repo.dispose();

        // Assert
        expect(gitRun.exitCode).toBe(0);
        expect(result).toMatchObject({ kind: 'picked', commits: [] });
        expect(onDisk(pair.peer, 'f')).toBe('plain A\n');
        expect({ ...twinState(pair.ours), head: '', ...leftovers(pair.ours) }).toEqual({
          ...twinState(pair.peer),
          head: '',
          ...leftovers(pair.peer),
        });
      });

      it('Then both refuse over a staged change and keep the failed pick as the todo head', async () => {
        // Arrange
        await pickBoth();
        for (const dir of [pair.peer, pair.ours]) {
          git(dir, 'config', 'merge.custom.driver', 'cp %B %A');
          writeFileSync(path.join(dir, 'staged'), 'staged\n');
          git(dir, 'add', 'staged');
        }
        const repo = await openRepository({ cwd: pair.ours });
        const sut = repo.cherryPick;

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'cherry-pick', '--continue']);
        const refusal = await failureOf(() => sut.continue());
        await repo.dispose();

        // Assert
        expect(gitRun.exitCode).toBe(128);
        expect(refusal).toBe('WORKING_TREE_DIRTY');
        expect(sequencerOf(pair.ours)).toEqual(sequencerOf(pair.peer));
        expect({ ...twinState(pair.ours), head: '', ...leftovers(pair.ours) }).toEqual({
          ...twinState(pair.peer),
          head: '',
          ...leftovers(pair.peer),
        });
      });
    });

    describe('When both tools apply the stash of the side', () => {
      it('Then both refuse and leave HEAD, the index, the work tree and the stash alone', async () => {
        // Arrange
        await buildTwins(pair, drivenHistory, [
          ['merge.custom.driver', driver],
          ...IDENTITY_CONFIG,
        ]);
        stashTheSide(pair.peer);
        stashTheSide(pair.ours);
        const before = { ...twinState(pair.peer), ...leftovers(pair.peer) };
        const sut = stashApply;

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'stash', 'apply']);
        const outcome = await failureOf(() => sut(createNodeContext({ workDir: pair.ours }), {}));

        // Assert
        expect(gitRun.exitCode).toBe(128);
        expect(gitRun.stderr).toContain('failed to execute internal merge for f');
        expect(outcome).toBe('MERGE_STRATEGY_FAILED');
        expect({ ...twinState(pair.peer), ...leftovers(pair.peer) }).toEqual(before);
        expect({ ...twinState(pair.ours), ...leftovers(pair.ours) }).toEqual(before);
      });
    });

    describe('When both tools rebase the side onto main', () => {
      it('Then both stop with the pick rescheduled and the work tree alone', async () => {
        // Arrange
        await buildTwins(pair, drivenHistory, [
          ['merge.custom.driver', driver],
          ...IDENTITY_CONFIG,
        ]);
        for (const dir of [pair.peer, pair.ours]) git(dir, 'checkout', '-q', 'side');
        const known = knownCommits();
        const repo = await openRepository({ cwd: pair.ours });
        const sut = repo.rebase;

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'rebase', 'main']);
        const outcome = await failureOf(() => sut.run({ upstream: 'main' }));
        await repo.dispose();

        // Assert
        expect(gitRun.exitCode).toBe(1);
        expect(outcome).toBe('MERGE_STRATEGY_FAILED');
        expect({ ...twinState(pair.ours), ...leftovers(pair.ours) }).toEqual({
          ...twinState(pair.peer),
          ...leftovers(pair.peer),
        });
        expect(rebaseStateOf(pair.ours, known)).toEqual(rebaseStateOf(pair.peer, known));
        expect(rebaseStateOf(pair.peer, known).files).toBeDefined();
      });
    });

    describe('When both tools rebase the side onto main interactively', () => {
      it('Then both stop with the pick rescheduled and the work tree alone', async () => {
        // Arrange
        await buildTwins(pair, drivenHistory, [
          ['merge.custom.driver', driver],
          ...IDENTITY_CONFIG,
        ]);
        for (const dir of [pair.peer, pair.ours]) git(dir, 'checkout', '-q', 'side');
        const pick = { action: 'pick' as const, oid: git(pair.ours, 'rev-parse', 'side').trim() };
        const known = knownCommits();
        const repo = await openRepository({ cwd: pair.ours });
        const sut = repo.rebase;

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'rebase', '-i', 'main'], {
          env: { ...runGitEnv(), GIT_SEQUENCE_EDITOR: 'true' },
        });
        const outcome = await failureOf(() => sut.run({ upstream: 'main', interactive: [pick] }));
        await repo.dispose();

        // Assert
        expect(gitRun.exitCode).toBe(1);
        expect(outcome).toBe('MERGE_STRATEGY_FAILED');
        expect({ ...twinState(pair.ours), ...leftovers(pair.ours) }).toEqual({
          ...twinState(pair.peer),
          ...leftovers(pair.peer),
        });
        expect(rebaseStateOf(pair.ours, known)).toEqual(rebaseStateOf(pair.peer, known));
        expect(rebaseStateOf(pair.peer, known).files).toBeDefined();
      });
    });

    describe('When both tools rebase a merge line onto main with --rebase-merges', () => {
      it('Then both stop with the merge line rescheduled', async () => {
        // Arrange
        await buildMergeLine(driver);
        const known = knownCommits();
        const repo = await openRepository({ cwd: pair.ours });
        const sut = repo.rebase;

        // Act
        const gitRun = tryRunGitWithExit(['-C', pair.peer, 'rebase', '-r', 'main'], {
          env: COMMIT_ENV,
        });
        const outcome = await failureOf(() => sut.run({ upstream: 'main', rebaseMerges: true }));
        await repo.dispose();

        // Assert
        expect(gitRun.exitCode).toBe(1);
        expect(outcome).toBe('MERGE_STRATEGY_FAILED');
        expect(rebaseStateOf(pair.ours, known)).toEqual(rebaseStateOf(pair.peer, known));
        expect(rebaseStateOf(pair.peer, known).files).toBeDefined();
        expect({ ...twinState(pair.ours), head: '', ...leftovers(pair.ours) }).toEqual({
          ...twinState(pair.peer),
          head: '',
          ...leftovers(pair.peer),
        });
      });
    });
  });
});

/** Driver names a byte apart: the config knows the first alone. */
const RAW_DRIVER = 'caf\xe9';
const OTHER_RAW_DRIVER = 'caf\xea';

describe.skipIf(!GIT_AVAILABLE || !POSIX)('Given a merge driver called by a raw name', () => {
  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('merge-driver-raw');
  });

  afterEach(async () => {
    await pair.dispose();
  });

  const diverge = (dir: string, attribute: string): void => {
    const commit = (message: string, body: string): void => {
      writeFileSync(path.join(dir, 'data.txt'), body);
      git(dir, 'add', '.');
      runGit(['-C', dir, 'commit', '-q', '-m', message], { env: COMMIT_ENV });
    };
    writeFileSync(
      path.join(dir, '.gitattributes'),
      Buffer.from(`data.txt merge=${attribute}\n`, 'latin1'),
    );
    commit('base', 'base\n');
    git(dir, 'checkout', '-q', '-b', 'theirs');
    commit('theirs', 'theirs\n');
    git(dir, 'checkout', '-q', 'main');
    commit('ours', 'ours\n');
    appendFileSync(
      path.join(dir, '.git', 'config'),
      Buffer.from(`[merge "${RAW_DRIVER}"]\n\tdriver = echo driven > %A\n`, 'latin1'),
    );
  };

  describe('When git and tsgit merge a file it is set on', () => {
    it.each([
      { attribute: RAW_DRIVER, verdict: 'the driver merges it', content: 'driven\n' },
      {
        attribute: OTHER_RAW_DRIVER,
        verdict: 'a name one byte apart leaves it in conflict',
        content: '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> theirs\n',
      },
    ])('Then $verdict', async ({ attribute, content }) => {
      // Arrange
      for (const dir of [pair.peer, pair.ours]) {
        runGit(['init', '-q', '-b', 'main', dir]);
        diverge(dir, attribute);
      }
      tryRunGit(['-C', pair.peer, 'merge', '-m', 'm', 'theirs'], { env: COMMIT_ENV });
      const repo = await openRepository({ cwd: pair.ours });
      const sut = repo.merge;

      // Act
      await sut.run({ rev: 'theirs', message: 'm', author: AUTHOR, committer: AUTHOR });
      await repo.dispose();

      // Assert
      const result = readFileSync(path.join(pair.ours, 'data.txt'), 'utf8');
      expect(result).toBe(content);
      expect(result).toBe(readFileSync(path.join(pair.peer, 'data.txt'), 'utf8'));
      expect(lsStage(pair.ours)).toBe(lsStage(pair.peer));
    });
  });
});
