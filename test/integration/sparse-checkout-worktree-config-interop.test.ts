/**
 * Cross-tool interop — sparse-checkout keys in the per-worktree config layer.
 *
 * @proves
 *   surface:        sparseCheckoutConfig
 *   bucket:         cross-tool-interop
 *   unique:         sparse keys resolve local-then-worktree and are written to config.worktree as git does
 *   interopSurface: config, sparseCheckoutFile
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readIndex } from '../../src/application/primitives/read-index.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import {
  GIT_AVAILABLE,
  initBothRepos,
  makePeerPair,
  type PeerPair,
  runGit,
  tryRunGitWithExit,
} from './interop-helpers.js';
import { COMMIT_ENV, commitOn, listing, regular } from './occupant-displacement-fixtures.js';

const CONE_FILE = '/*\n!/*/\n/b/\n';
const AUTHOR = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
} as const;

const seedFixture = (dir: string): void => {
  const main = commitOn(dir, [
    regular('a/f', 'f1\n'),
    regular('b/f', 'f1\n'),
    regular('top', 't\n'),
  ]);
  const other = commitOn(
    dir,
    [regular('a/f', 'f2\n'), regular('a/g', 'g\n'), regular('b/f', 'f2\n'), regular('top', 't\n')],
    main,
  );
  runGit(['-C', dir, 'update-ref', 'refs/heads/main', main]);
  runGit(['-C', dir, 'update-ref', 'refs/heads/other', other]);
  runGit(['-C', dir, 'reset', '-q', '--hard', 'main']);
};

const tagView = async (repo: Repository): Promise<string> =>
  (await readIndex(repo.ctx)).entries
    .map((e) => `${e.flags.skipWorktree ? 'S' : 'H'} ${e.path}\n`)
    .join('');
// Reader parity only: both views clear the bit of a present file, so they cannot show a wrong stored bit.
const gitTagView = (dir: string): string => runGit(['-C', dir, 'ls-files', '-t']);
// Twin comparison after a write: the stored bits, read with the clear turned off.
const storedTagView = (dir: string): string =>
  runGit(['-C', dir, '-c', 'sparse.expectFilesOutsideOfPatterns=true', 'ls-files', '-t']);

const writeConeFile = (dir: string): void => {
  mkdirSync(join(dir, '.git', 'info'), { recursive: true });
  writeFileSync(join(dir, '.git', 'info', 'sparse-checkout'), CONE_FILE);
};
const gitConfig = (dir: string, key: string, value: string): void => {
  runGit(['-C', dir, 'config', key, value]);
};

interface ReaderRow {
  readonly id: string;
  readonly extension: string | undefined;
  readonly local: ReadonlyArray<readonly [string, string]>;
  readonly worktreeFile: string | undefined;
  readonly listingOnly?: boolean;
  readonly viaSet?: boolean;
}

const WT_TRUE = '[core]\n\tsparseCheckout = true\n\tsparseCheckoutCone = true\n';
const CONE_ON: readonly [string, string] = ['core.sparseCheckoutCone', 'true'];

const READER_ROWS: ReadonlyArray<ReaderRow> = [
  { id: 'T0', extension: undefined, local: [], worktreeFile: undefined, viaSet: true },
  { id: 'R1', extension: undefined, local: [], worktreeFile: WT_TRUE },
  {
    id: 'R2',
    extension: 'true',
    local: [CONE_ON],
    worktreeFile: '[core]\n\tsparseCheckout = true\n',
  },
  {
    id: 'R3',
    extension: 'true',
    local: [['core.sparseCheckout', 'true'], CONE_ON],
    worktreeFile: undefined,
  },
  {
    id: 'R4',
    extension: 'true',
    local: [['core.sparseCheckout', 'true'], CONE_ON],
    worktreeFile: '[core]\n\tsparseCheckout = false\n',
  },
  {
    id: 'R5',
    extension: 'true',
    local: [['core.sparseCheckout', 'false'], CONE_ON],
    worktreeFile: '[core]\n\tsparseCheckout = true\n',
  },
  {
    id: 'R11',
    extension: undefined,
    local: [],
    worktreeFile: '[core]\n\tsparseCheckout = bogus\n',
  },
  { id: 'M2', extension: undefined, local: [], worktreeFile: '[core' },
  { id: 'V1', extension: 'true', local: [CONE_ON], worktreeFile: '[core]\n\tsparseCheckout\n' },
  {
    id: 'D1',
    extension: 'true',
    local: [],
    worktreeFile: '[core]\n\tsparseCheckout = true\n\tsparseCheckout = false\n',
  },
  {
    id: 'X1',
    extension: 'yes',
    local: [CONE_ON],
    worktreeFile: '[core]\n\tsparseCheckout = true\n',
  },
];

describe.skipIf(!GIT_AVAILABLE)('sparse-checkout worktree-config interop', () => {
  let pair: PeerPair;
  const extraDirs: string[] = [];

  beforeEach(async () => {
    pair = await makePeerPair('sparse-worktree-config');
    initBothRepos(pair.peer, pair.ours);
    for (const dir of [pair.peer, pair.ours]) seedFixture(dir);
  });

  afterEach(async () => {
    await pair.dispose();
    for (const dir of extraDirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  const bothSides = (action: (dir: string) => void): void => {
    for (const dir of [pair.peer, pair.ours]) action(dir);
  };

  const prepare = (row: ReaderRow): void =>
    bothSides((dir) => {
      if (row.viaSet === true) {
        runGit(['-C', dir, 'sparse-checkout', 'set', '--cone', 'b']);
        return;
      }
      writeConeFile(dir);
      if (row.extension !== undefined) gitConfig(dir, 'extensions.worktreeConfig', row.extension);
      for (const [key, value] of row.local) gitConfig(dir, key, value);
      if (row.worktreeFile !== undefined) {
        writeFileSync(join(dir, '.git', 'config.worktree'), row.worktreeFile);
      }
    });

  describe.each(READER_ROWS)('Given reader row $id', (row) => {
    describe('When both tools check out the other branch', () => {
      it('Then the index tags and the work tree match git', async () => {
        // Arrange
        prepare(row);
        runGit(['-C', pair.peer, 'checkout', '-q', 'other']);
        const repo = await openRepository({ cwd: pair.ours });

        // Act
        await repo.checkout({ rev: 'other' });

        // Assert
        expect(await tagView(repo)).toBe(gitTagView(pair.peer));
        expect(storedTagView(pair.ours)).toBe(storedTagView(pair.peer));
        expect(listing(pair.ours)).toEqual(listing(pair.peer));
      });
    });
  });

  describe('Given the extension switched off after a sparse set', () => {
    describe('When both tools check out the other branch', () => {
      it('Then the work tree matches git', async () => {
        // Arrange
        bothSides((dir) => {
          runGit(['-C', dir, 'sparse-checkout', 'set', '--cone', 'b']);
          gitConfig(dir, 'extensions.worktreeConfig', 'false');
        });
        runGit(['-C', pair.peer, 'checkout', '-q', 'other']);
        const repo = await openRepository({ cwd: pair.ours });

        // Act
        await repo.checkout({ rev: 'other' });

        // Assert
        expect(listing(pair.ours)).toEqual(listing(pair.peer));
      });
    });
  });

  describe('Given a sparse work tree set through git', () => {
    const sparseSet = (): void =>
      bothSides((dir) => runGit(['-C', dir, 'sparse-checkout', 'set', '--cone', 'b']));
    const expectSameState = (): void => {
      expect(storedTagView(pair.ours)).toBe(storedTagView(pair.peer));
      expect(listing(pair.ours)).toEqual(listing(pair.peer));
    };

    describe('When both tools reset --hard to the other branch', () => {
      it('Then the index tags and the work tree match git', async () => {
        // Arrange
        sparseSet();
        runGit(['-C', pair.peer, 'reset', '-q', '--hard', 'other']);
        const repo = await openRepository({ cwd: pair.ours });

        // Act
        await repo.reset({ mode: 'hard', rev: 'other' });

        // Assert
        expectSameState();
      });
    });

    describe('When both tools reset --mixed to the other branch', () => {
      it('Then the index tags and the work tree match git', async () => {
        // Arrange
        sparseSet();
        runGit(['-C', pair.peer, 'reset', '-q', 'other']);
        const repo = await openRepository({ cwd: pair.ours });

        // Act
        await repo.reset({ mode: 'mixed', rev: 'other' });

        // Assert
        expectSameState();
      });
    });

    describe('When both tools fast-forward merge the other branch', () => {
      it('Then the index tags and the work tree match git', async () => {
        // Arrange
        sparseSet();
        runGit(['-C', pair.peer, 'merge', '-q', '--ff-only', 'other']);
        const repo = await openRepository({ cwd: pair.ours });

        // Act
        await repo.merge.run({ rev: 'other', fastForward: 'only' });

        // Assert
        expectSameState();
      });
    });
  });

  describe('Given a diverged main and a sparse work tree set through git', () => {
    describe('When both tools three-way merge the other branch', () => {
      it('Then the index tags and the work tree match git', async () => {
        // Arrange
        bothSides((dir) => {
          const main = runGit(['-C', dir, 'rev-parse', 'main']).trim();
          const next = commitOn(
            dir,
            [regular('a/f', 'f1\n'), regular('b/f', 'f1\n'), regular('top', 't2\n')],
            main,
          );
          runGit(['-C', dir, 'update-ref', 'refs/heads/main', next]);
          runGit(['-C', dir, 'reset', '-q', '--hard', 'main']);
          runGit(['-C', dir, 'sparse-checkout', 'set', '--cone', 'b']);
        });
        runGit(['-C', pair.peer, 'merge', '-q', '--no-edit', 'other'], { env: COMMIT_ENV });
        const repo = await openRepository({ cwd: pair.ours });

        // Act
        await repo.merge.run({ rev: 'other', message: 'm', author: AUTHOR });

        // Assert
        expect(storedTagView(pair.ours)).toBe(storedTagView(pair.peer));
        expect(listing(pair.ours)).toEqual(listing(pair.peer));
      });
    });
  });

  describe('Given a linked worktree made sparse through git', () => {
    interface Side {
      readonly main: string;
      readonly linked: string;
    }
    const linkedSide = async (main: string): Promise<Side> => {
      const parent = await mkdtemp(join(tmpdir(), 'tsgit-wt-'));
      extraDirs.push(parent);
      const linked = join(parent, 'wt');
      runGit(['-C', main, 'worktree', 'add', '-q', linked, '-b', 'side']);
      runGit(['-C', linked, 'sparse-checkout', 'set', '--cone', 'b']);
      return { main, linked };
    };

    describe('When both tools detach-checkout the other branch in the main worktree', () => {
      it('Then the main worktree stays unaffected as in git', async () => {
        // Arrange
        const peer = await linkedSide(pair.peer);
        const ours = await linkedSide(pair.ours);
        runGit(['-C', peer.main, 'checkout', '-q', '--detach', 'other']);
        const repo = await openRepository({ cwd: ours.main });

        // Act
        await repo.checkout({ rev: 'other', detach: true });

        // Assert
        expect(storedTagView(ours.main)).toBe(storedTagView(peer.main));
        expect(listing(ours.main).filter((e) => !e.startsWith('.'))).toEqual(
          listing(peer.main).filter((e) => !e.startsWith('.')),
        );
      });
    });

    describe('When both tools detach-checkout the other branch in the linked worktree', () => {
      it('Then the index tags and the work tree match git', async () => {
        // Arrange
        const peer = await linkedSide(pair.peer);
        const ours = await linkedSide(pair.ours);
        runGit(['-C', peer.linked, 'checkout', '-q', '--detach', 'other']);
        const repo = await openRepository({ cwd: ours.linked });

        // Act
        await repo.checkout({ rev: 'other', detach: true });

        // Assert
        expect(storedTagView(ours.linked)).toBe(storedTagView(peer.linked));
        expect(listing(ours.linked)).toEqual(listing(peer.linked));
        expect(existsSync(join(ours.main, '.git', 'worktrees', 'wt', 'config.worktree'))).toBe(
          existsSync(join(peer.main, '.git', 'worktrees', 'wt', 'config.worktree')),
        );
      });
    });
  });

  describe('Given a bad sparse boolean planted in the layered config', () => {
    interface RefusalData {
      readonly code: string;
      readonly key?: string;
      readonly value?: string;
      readonly source?: string;
      readonly line?: number;
    }
    const plant = (
      worktreeFile: string,
      local: ReadonlyArray<readonly [string, string]> = [],
    ): void =>
      bothSides((dir) => {
        gitConfig(dir, 'extensions.worktreeConfig', 'true');
        for (const [key, value] of local) gitConfig(dir, key, value);
        writeFileSync(join(dir, '.git', 'config.worktree'), worktreeFile);
      });
    const refusalOf = async (action: () => Promise<unknown>): Promise<RefusalData> => {
      try {
        await action();
      } catch (error) {
        return (error as { readonly data: RefusalData }).data;
      }
      throw new Error('expected a refusal');
    };
    const expectGitRefuses = (args: ReadonlyArray<string>, stderr: string): void => {
      const git = tryRunGitWithExit(['-C', pair.peer, ...args]);
      expect(git.exitCode).toBe(128);
      expect(git.stderr).toContain(stderr);
    };

    interface BadRow {
      readonly id: string;
      readonly worktreeFile: string;
      readonly local: ReadonlyArray<readonly [string, string]>;
      readonly key: string;
      readonly value: string;
      readonly source: string;
    }
    const BAD_ROWS: ReadonlyArray<BadRow> = [
      {
        id: 'R10',
        worktreeFile: '[core]\n\tsparseCheckout = bogus\n',
        local: [],
        key: 'core.sparsecheckout',
        value: 'bogus',
        source: '/.git/config.worktree',
      },
      {
        id: 'R12',
        worktreeFile: '[core]\n\tsparseCheckout = true\n\tsparseCheckoutCone = bogus\n',
        local: [],
        key: 'core.sparsecheckoutcone',
        value: 'bogus',
        source: '/.git/config.worktree',
      },
      {
        id: 'O1',
        worktreeFile: '[core]\n\tsparseCheckout = bogus2\n',
        local: [['core.sparseCheckout', 'bogus1']],
        key: 'core.sparsecheckout',
        value: 'bogus1',
        source: '/.git/config',
      },
      {
        id: 'O2',
        worktreeFile: '[core]\n\tsparseCheckout = bogus2\n',
        local: [['core.sparseCheckoutCone', 'bogus1']],
        key: 'core.sparsecheckoutcone',
        value: 'bogus1',
        source: '/.git/config',
      },
    ];

    describe.each(BAD_ROWS)('When row $id is checked out by both tools', (row) => {
      it('Then tsgit refuses as git does', async () => {
        // Arrange
        plant(row.worktreeFile, row.local);
        expectGitRefuses(
          ['checkout', 'other'],
          `bad boolean config value '${row.value}' for '${row.key}'`,
        );
        const repo = await openRepository({ cwd: pair.ours });

        // Act
        const result = await refusalOf(() => repo.checkout({ rev: 'other' }));

        // Assert
        expect(result.code).toBe('CONFIG_BAD_BOOLEAN_VALUE');
        expect(result.key).toBe(row.key);
        expect(result.value).toBe(row.value);
        expect(result.source?.endsWith(row.source)).toBe(true);
      });
    });

    describe.each(BAD_ROWS)('When row $id is queried for status by both tools', (row) => {
      it('Then tsgit refuses as git does', async () => {
        // Arrange
        plant(row.worktreeFile, row.local);
        expectGitRefuses(['status'], `bad boolean config value '${row.value}' for '${row.key}'`);
        const repo = await openRepository({ cwd: pair.ours });

        // Act
        const result = await refusalOf(() => repo.status());

        // Assert
        expect(result.code).toBe('CONFIG_BAD_BOOLEAN_VALUE');
        expect(result.key).toBe(row.key);
        expect(result.value).toBe(row.value);
        expect(result.source?.endsWith(row.source)).toBe(true);
      });
    });

    describe.each([
      { id: 'M1', local: [] as ReadonlyArray<readonly [string, string]> },
      { id: 'O3', local: [['core.sparseCheckout', 'bogus1']] as const },
    ])('When row $id has a malformed config.worktree', ({ local }) => {
      it('Then opening refuses on the worktree file as git does', async () => {
        // Arrange
        plant('[core\n', local);
        expectGitRefuses(['status'], 'bad config line 1 in file .git/config.worktree');

        // Act
        const result = await refusalOf(() => openRepository({ cwd: pair.ours }));

        // Assert
        expect(result.code).toBe('CONFIG_PARSE_ERROR');
        expect(result.line).toBe(1);
        expect(result.source?.endsWith('/.git/config.worktree')).toBe(true);
      });
    });
  });

  describe('sparse-checkout verbs on a sparse repository', () => {
    const readFile = (dir: string, name: string): string =>
      readFileSync(join(dir, '.git', name), 'utf8');
    const gitList = (dir: string): ReadonlyArray<string> =>
      runGit(['-C', dir, 'sparse-checkout', 'list'])
        .split('\n')
        .filter((line) => line !== '');
    const expectSameConfigFiles = (): void => {
      expect(readFile(pair.ours, 'config')).toBe(readFile(pair.peer, 'config'));
      expect(existsSync(join(pair.ours, '.git', 'config.worktree'))).toBe(
        existsSync(join(pair.peer, '.git', 'config.worktree')),
      );
      if (existsSync(join(pair.peer, '.git', 'config.worktree'))) {
        expect(readFile(pair.ours, 'config.worktree')).toBe(readFile(pair.peer, 'config.worktree'));
      }
    };
    const expectSamePatternFile = (): void => {
      expect(readFile(pair.ours, 'info/sparse-checkout')).toBe(
        readFile(pair.peer, 'info/sparse-checkout'),
      );
    };
    const sparseSetCone = (): void =>
      bothSides((dir) => runGit(['-C', dir, 'sparse-checkout', 'set', '--cone', 'b']));
    const localOnly = (cone: string): void =>
      bothSides((dir) => {
        writeConeFile(dir);
        gitConfig(dir, 'core.sparseCheckout', 'true');
        gitConfig(dir, 'core.sparseCheckoutCone', cone);
      });
    const writePatterns = (text: string): void =>
      bothSides((dir) => {
        mkdirSync(join(dir, '.git', 'info'), { recursive: true });
        writeFileSync(join(dir, '.git', 'info', 'sparse-checkout'), text);
      });

    describe('Given a cone set through git, When both tools list after the cone key flips in the worktree layer', () => {
      it('Then the list matches git before and after the flip', async () => {
        // Arrange
        sparseSetCone();
        const listOurs = async (): Promise<{ cone: boolean; patterns: ReadonlyArray<string> }> => {
          const repo = await openRepository({ cwd: pair.ours });
          return repo.sparseCheckout.list();
        };

        // Act
        const before = await listOurs();
        const gitBefore = gitList(pair.peer);
        bothSides((dir) =>
          runGit(['-C', dir, 'config', '--worktree', 'core.sparseCheckoutCone', 'false']),
        );
        const after = await listOurs();
        const gitAfter = gitList(pair.peer);

        // Assert
        expect(before).toEqual({ cone: true, patterns: gitBefore });
        expect(after).toEqual({ cone: false, patterns: gitAfter });
        expect(after.patterns).toEqual(['/*', '!/*/', '/b/']);
      });
    });

    describe.each([
      {
        id: 'R7',
        cone: 'false',
        worktree: '[core]\n\tsparseCheckout = true\n\tsparseCheckoutCone = false\n',
        local: 'true',
      },
      {
        id: 'R8',
        cone: 'true',
        worktree: '[core]\n\tsparseCheckout = true\n\tsparseCheckoutCone = true\n',
        local: 'false',
      },
    ])('Given layered cone keys, row $id', (row) => {
      describe('When both tools list', () => {
        it('Then the list matches git', async () => {
          // Arrange
          bothSides((dir) => {
            writeConeFile(dir);
            gitConfig(dir, 'extensions.worktreeConfig', 'true');
            gitConfig(dir, 'core.sparseCheckout', 'true');
            gitConfig(dir, 'core.sparseCheckoutCone', row.local);
            writeFileSync(join(dir, '.git', 'config.worktree'), row.worktree);
          });
          const repo = await openRepository({ cwd: pair.ours });
          const sut = repo.sparseCheckout.list;

          // Act
          const result = await sut();

          // Assert
          expect(result.patterns).toEqual(gitList(pair.peer));
          expect(result.cone).toBe(row.cone === 'true');
        });
      });
    });

    describe('Given the extension off and a worktree file holding a cone key', () => {
      describe('When both tools list', () => {
        it('Then the worktree file is ignored as in git', async () => {
          // Arrange
          bothSides((dir) => {
            writeConeFile(dir);
            gitConfig(dir, 'core.sparseCheckout', 'true');
            gitConfig(dir, 'core.sparseCheckoutCone', 'true');
            writeFileSync(
              join(dir, '.git', 'config.worktree'),
              '[core]\n\tsparseCheckoutCone = false\n',
            );
          });
          const repo = await openRepository({ cwd: pair.ours });
          const sut = repo.sparseCheckout.list;

          // Act
          const result = await sut();

          // Assert
          expect(result.patterns).toEqual(gitList(pair.peer));
          expect(result.cone).toBe(true);
        });
      });
    });

    describe('Given a cone set through git', () => {
      describe('When both tools add a directory', () => {
        it('Then the config files, pattern file and tags match git', async () => {
          // Arrange
          sparseSetCone();
          runGit(['-C', pair.peer, 'sparse-checkout', 'add', 'a']);
          const repo = await openRepository({ cwd: pair.ours });
          const sut = repo.sparseCheckout.add;

          // Act
          await sut({ patterns: ['a'] });

          // Assert
          expectSameConfigFiles();
          expectSamePatternFile();
          expect(storedTagView(pair.ours)).toBe(storedTagView(pair.peer));
        });
      });

      describe('When both tools reapply', () => {
        it('Then the config files and tags match git and the cone is reported', async () => {
          // Arrange
          sparseSetCone();
          runGit(['-C', pair.peer, 'sparse-checkout', 'reapply']);
          const repo = await openRepository({ cwd: pair.ours });
          const sut = repo.sparseCheckout.reapply;

          // Act
          const result = await sut();

          // Assert
          expect(result.cone).toBe(true);
          expectSameConfigFiles();
          expect(storedTagView(pair.ours)).toBe(storedTagView(pair.peer));
        });
      });
    });

    describe('Given a local-only sparse non-cone repository', () => {
      describe('When both tools add a pattern', () => {
        it('Then the config stays unchanged and the pattern file matches git', async () => {
          // Arrange
          bothSides((dir) => gitConfig(dir, 'core.sparseCheckout', 'true'));
          writePatterns('/b/\n');
          runGit(['-C', pair.peer, 'sparse-checkout', 'add', 'a']);
          const repo = await openRepository({ cwd: pair.ours });
          const sut = repo.sparseCheckout.add;

          // Act
          await sut({ patterns: ['a'] });

          // Assert
          expectSameConfigFiles();
          expectSamePatternFile();
          expect(readFile(pair.ours, 'info/sparse-checkout')).toBe('/b/\na\n');
        });
      });
    });

    describe.each([
      { id: 'B7', cone: 'true' },
      { id: 'B8', cone: 'true' },
    ])('Given a local true/true repository, row $id', (row) => {
      describe('When both tools run the verb', () => {
        it('Then the config files match git', async () => {
          // Arrange
          localOnly(row.cone);
          const gitVerb = row.id === 'B7' ? ['add', 'a'] : ['reapply'];
          runGit(['-C', pair.peer, 'sparse-checkout', ...gitVerb]);
          const repo = await openRepository({ cwd: pair.ours });

          // Act
          if (row.id === 'B7') await repo.sparseCheckout.add({ patterns: ['a'] });
          else await repo.sparseCheckout.reapply();

          // Assert
          expectSameConfigFiles();
        });
      });
    });

    describe.each([
      { id: 'S1', cone: 'false', patterns: ['/a/'], expected: '/a/\n' },
      { id: 'S2', cone: 'true', patterns: ['a'], expected: undefined },
    ])('Given a local sparse repository without an explicit mode, row $id', (row) => {
      describe('When both tools set patterns without a cone flag', () => {
        it('Then the config files and pattern file match git', async () => {
          // Arrange
          localOnly(row.cone);
          runGit(['-C', pair.peer, 'sparse-checkout', 'set', ...row.patterns]);
          const repo = await openRepository({ cwd: pair.ours });
          const sut = repo.sparseCheckout.set;

          // Act
          await sut({ patterns: row.patterns });

          // Assert
          expectSameConfigFiles();
          expectSamePatternFile();
          if (row.expected !== undefined) {
            expect(readFile(pair.ours, 'info/sparse-checkout')).toBe(row.expected);
          }
        });
      });
    });
  });

  describe('sparse-checkout write verbs', () => {
    const readFile = (dir: string, name: string): string =>
      readFileSync(join(dir, '.git', name), 'utf8');
    const readOptional = (dir: string, name: string): string | undefined =>
      existsSync(join(dir, '.git', name)) ? readFile(dir, name) : undefined;
    const normalize = (text: string | undefined, dir: string): string | undefined =>
      text?.split(dir).join('<work>');
    const expectSameConfigFiles = (): void => {
      for (const name of ['config', 'config.worktree']) {
        expect(normalize(readOptional(pair.ours, name), pair.ours)).toBe(
          normalize(readOptional(pair.peer, name), pair.peer),
        );
      }
    };
    const expectSameState = (): void => {
      expectSameConfigFiles();
      expect(readOptional(pair.ours, 'info/sparse-checkout')).toBe(
        readOptional(pair.peer, 'info/sparse-checkout'),
      );
      expect(storedTagView(pair.ours)).toBe(storedTagView(pair.peer));
      expect(listing(pair.ours)).toEqual(listing(pair.peer));
    };

    interface Verb {
      readonly args: ReadonlyArray<string>;
      readonly run: (repo: Repository) => Promise<unknown>;
    }
    const setCone = (dirs: ReadonlyArray<string>): Verb => ({
      args: ['set', '--cone', ...dirs],
      run: (repo) => repo.sparseCheckout.set({ patterns: dirs, cone: true }),
    });
    const setNonCone = (patterns: ReadonlyArray<string>): Verb => ({
      args: ['set', '--no-cone', ...patterns],
      run: (repo) => repo.sparseCheckout.set({ patterns, cone: false }),
    });
    const setPlain = (patterns: ReadonlyArray<string>): Verb => ({
      args: ['set', ...patterns],
      run: (repo) => repo.sparseCheckout.set({ patterns }),
    });
    const disable: Verb = {
      args: ['disable'],
      run: (repo) => repo.sparseCheckout.disable(),
    };

    interface WriteRow {
      readonly id: string;
      readonly setup: (dir: string) => void;
      readonly verbs: ReadonlyArray<Verb>;
    }
    const noSetup = (): void => undefined;
    const WRITE_ROWS: ReadonlyArray<WriteRow> = [
      { id: 'B1', setup: noSetup, verbs: [setCone(['b'])] },
      { id: 'P-nc', setup: noSetup, verbs: [setNonCone(['/b/'])] },
      {
        id: 'P-pre',
        setup: (dir) => {
          gitConfig(dir, 'core.sparseCheckout', 'true');
          gitConfig(dir, 'core.sparseCheckoutCone', 'false');
        },
        verbs: [setCone(['b'])],
      },
      {
        id: 'B2',
        setup: (dir) => gitConfig(dir, 'extensions.worktreeConfig', 'false'),
        verbs: [setCone(['b'])],
      },
      {
        id: 'B3',
        setup: (dir) => gitConfig(dir, 'core.worktree', dir),
        verbs: [setCone(['b'])],
      },
      {
        id: 'B4',
        setup: (dir) => gitConfig(dir, 'core.repositoryformatversion', '1'),
        verbs: [setCone(['b'])],
      },
      { id: 'B5', setup: noSetup, verbs: [setCone(['b']), setNonCone(['/a/'])] },
      { id: 'B6', setup: noSetup, verbs: [setCone(['b']), disable, setPlain(['b'])] },
      {
        id: 'S3',
        setup: (dir) => gitConfig(dir, 'core.sparseCheckout', 'true'),
        verbs: [setCone(['a'])],
      },
      {
        id: 'S4',
        setup: (dir) => gitConfig(dir, 'core.sparseCheckoutCone', 'false'),
        verbs: [setPlain(['a'])],
      },
      {
        id: 'S6',
        setup: (dir) => {
          writeConeFile(dir);
          gitConfig(dir, 'core.sparseCheckout', 'true');
        },
        verbs: [disable],
      },
      { id: 'P-dis', setup: noSetup, verbs: [setCone(['b']), disable] },
      { id: 'P-dis0', setup: noSetup, verbs: [disable] },
    ];

    describe.each(WRITE_ROWS)('Given write row $id', (row) => {
      describe('When both tools run the verbs', () => {
        it('Then the config files, pattern file, index tags and work tree match git', async () => {
          // Arrange
          bothSides(row.setup);
          for (const verb of row.verbs) {
            runGit(['-C', pair.peer, 'sparse-checkout', ...verb.args]);
          }
          const repo = await openRepository({ cwd: pair.ours });

          // Act
          for (const verb of row.verbs) await verb.run(repo);

          // Assert
          expectSameState();
        });
      });
    });

    describe('Given a cone set by tsgit', () => {
      describe('When both tools check out the other branch', () => {
        it('Then git reads what tsgit wrote and the index tags match', async () => {
          // Arrange
          runGit(['-C', pair.peer, 'sparse-checkout', 'set', '--cone', 'b']);
          const repo = await openRepository({ cwd: pair.ours });
          await repo.sparseCheckout.set({ patterns: ['b'], cone: true });
          expectSameConfigFiles();

          // Act
          runGit(['-C', pair.peer, 'checkout', '-q', 'other']);
          runGit(['-C', pair.ours, 'checkout', '-q', 'other']);

          // Assert
          expect(storedTagView(pair.ours)).toBe(storedTagView(pair.peer));
          expect(listing(pair.ours)).toEqual(listing(pair.peer));
          expect(storedTagView(pair.ours)).toBe('S a/f\nS a/g\nH b/f\nH top\n');
        });
      });
    });

    describe('Given a sparse set by git on both sides and tsgit disabling one', () => {
      describe('When both tools list and check out the other branch', () => {
        it('Then git behaves the same on both sides', async () => {
          // Arrange
          sparseSetConeBoth();
          runGit(['-C', pair.peer, 'sparse-checkout', 'disable']);
          const repo = await openRepository({ cwd: pair.ours });

          // Act
          await repo.sparseCheckout.disable();

          // Assert
          expectSameConfigFiles();
          const listOurs = tryRunGitWithExit(['-C', pair.ours, 'sparse-checkout', 'list']);
          const listPeer = tryRunGitWithExit(['-C', pair.peer, 'sparse-checkout', 'list']);
          expect(listOurs.exitCode).toBe(listPeer.exitCode);
          expect(listOurs.stderr).toBe(listPeer.stderr);
          runGit(['-C', pair.peer, 'checkout', '-q', 'other']);
          runGit(['-C', pair.ours, 'checkout', '-q', 'other']);
          expect(storedTagView(pair.ours)).toBe(storedTagView(pair.peer));
          expect(listing(pair.ours)).toEqual(listing(pair.peer));
        });
      });
    });

    describe('Given a linked worktree on both sides', () => {
      const linkedOf = async (main: string): Promise<string> => {
        const parent = await mkdtemp(join(tmpdir(), 'tsgit-wt-'));
        extraDirs.push(parent);
        const linked = join(parent, 'wt');
        runGit(['-C', main, 'worktree', 'add', '-q', linked, '-b', 'side']);
        return linked;
      };
      describe('When both tools set a cone inside the linked worktree', () => {
        it('Then the worktree config, the common config and main behave as in git', async () => {
          // Arrange
          const peerLinked = await linkedOf(pair.peer);
          const oursLinked = await linkedOf(pair.ours);
          runGit(['-C', peerLinked, 'sparse-checkout', 'set', '--cone', 'b']);
          const repo = await openRepository({ cwd: oursLinked });

          // Act
          await repo.sparseCheckout.set({ patterns: ['b'], cone: true });

          // Assert
          const linkedConfig = (main: string): string | undefined =>
            readOptional(main, 'worktrees/wt/config.worktree');
          expect(linkedConfig(pair.ours)).toBe(linkedConfig(pair.peer));
          expect(readOptional(pair.ours, 'config')).toBe(readOptional(pair.peer, 'config'));
          expect(readOptional(pair.ours, 'config.worktree')).toBe(
            readOptional(pair.peer, 'config.worktree'),
          );
          const listOurs = tryRunGitWithExit(['-C', pair.ours, 'sparse-checkout', 'list']);
          const listPeer = tryRunGitWithExit(['-C', pair.peer, 'sparse-checkout', 'list']);
          expect(listOurs.exitCode).toBe(listPeer.exitCode);
          expect(listOurs.stderr).toBe(listPeer.stderr);
          expect(listing(oursLinked)).toEqual(listing(peerLinked));
        });
      });
    });

    describe('Given a linked worktree of a bare clone on both sides', () => {
      const bareWithLinked = async (source: string): Promise<{ bare: string; linked: string }> => {
        const parent = await mkdtemp(join(tmpdir(), 'tsgit-bare-'));
        extraDirs.push(parent);
        const bare = join(parent, 'bare.git');
        const linked = join(parent, 'wt');
        runGit(['clone', '-q', '--bare', source, bare]);
        runGit(['-C', bare, 'worktree', 'add', '-q', linked]);
        return { bare, linked };
      };
      describe('When both tools set a non-cone pattern inside the linked worktree', () => {
        it('Then core.bare moves to the main worktree config and git still sees a work tree', async () => {
          // Arrange
          const peer = await bareWithLinked(pair.peer);
          const ours = await bareWithLinked(pair.ours);
          runGit(['-C', peer.linked, 'sparse-checkout', 'set', '--no-cone', 'a/']);
          const repo = await openRepository({ cwd: ours.linked });

          // Act
          await repo.sparseCheckout.set({ patterns: ['a/'], cone: false });

          // Assert
          const configOf = (bare: string): string | undefined =>
            existsSync(join(bare, 'config.worktree'))
              ? readFileSync(join(bare, 'config.worktree'), 'utf8')
              : undefined;
          expect(configOf(ours.bare)).toBe('[core]\n\tbare = true\n');
          expect(configOf(ours.bare)).toBe(configOf(peer.bare));
          const bareFlag = (linked: string): string =>
            runGit(['-C', linked, 'rev-parse', '--is-bare-repository']).trim();
          expect(bareFlag(ours.linked)).toBe('false');
          expect(bareFlag(ours.linked)).toBe(bareFlag(peer.linked));
        });
      });
    });

    describe('Given a locked index on both sides', () => {
      describe('When both tools set a cone', () => {
        it('Then both record the config, refuse the work-tree update and write no pattern file', async () => {
          // Arrange
          bothSides((dir) => writeFileSync(join(dir, '.git', 'index.lock'), ''));
          const gitRun = tryRunGitWithExit([
            '-C',
            pair.peer,
            'sparse-checkout',
            'set',
            '--cone',
            'b',
          ]);
          const repo = await openRepository({ cwd: pair.ours });

          // Act
          let caught: unknown;
          try {
            await repo.sparseCheckout.set({ patterns: ['b'], cone: true });
          } catch (err) {
            caught = err;
          }

          // Assert
          expect(gitRun.exitCode).not.toBe(0);
          expect((caught as { data?: { code?: string } }).data?.code).toBe('RESOURCE_LOCKED');
          expect(readOptional(pair.ours, 'config')).toBe(readOptional(pair.peer, 'config'));
          expect(readOptional(pair.ours, 'config.worktree')).toBe(
            readOptional(pair.peer, 'config.worktree'),
          );
          expect(readOptional(pair.ours, 'info/sparse-checkout')).toBe(
            readOptional(pair.peer, 'info/sparse-checkout'),
          );
        });
      });
    });

    describe('Given a worktree that is not sparse on both sides', () => {
      describe('When both tools list', () => {
        it('Then both refuse', async () => {
          // Arrange
          const gitRun = tryRunGitWithExit(['-C', pair.peer, 'sparse-checkout', 'list']);
          const repo = await openRepository({ cwd: pair.ours });

          // Act
          let caught: unknown;
          try {
            await repo.sparseCheckout.list();
          } catch (err) {
            caught = err;
          }

          // Assert
          expect(gitRun.exitCode).toBe(128);
          expect(gitRun.stderr).toContain('this worktree is not sparse');
          expect((caught as { data?: unknown }).data).toEqual({
            code: 'INVALID_OPTION',
            option: 'action',
            reason: 'list requires sparse checkout to be enabled',
          });
        });
      });
    });

    describe('Given a non-cone file with trailing spaces, an escaped backslash and a whitespace-only line', () => {
      const PATTERN_TEXT = '# c\n\n/a/\nfoo  \nbar\\ \nesc\\\\  \n  \n';
      const seedPatterns = (): void =>
        bothSides((dir) => {
          runGit(['-C', dir, 'sparse-checkout', 'set', '--no-cone', '/a/']);
          writeFileSync(join(dir, '.git', 'info', 'sparse-checkout'), PATTERN_TEXT);
        });

      describe('When both tools list', () => {
        it('Then the listed patterns match git', async () => {
          // Arrange
          seedPatterns();
          const repo = await openRepository({ cwd: pair.ours });

          // Act
          const result = await repo.sparseCheckout.list();

          // Assert
          const gitList = runGit(['-C', pair.peer, 'sparse-checkout', 'list']);
          expect(result.patterns.map((pattern) => `${pattern}\n`).join('')).toBe(gitList);
        });
      });

      describe('When both tools add a pattern', () => {
        it('Then the rewritten pattern file matches git', async () => {
          // Arrange
          seedPatterns();
          runGit(['-C', pair.peer, 'sparse-checkout', 'add', '/b/']);
          const repo = await openRepository({ cwd: pair.ours });

          // Act
          await repo.sparseCheckout.add({ patterns: ['/b/'] });

          // Assert
          expect(readOptional(pair.ours, 'info/sparse-checkout')).toBe(
            readOptional(pair.peer, 'info/sparse-checkout'),
          );
        });
      });
    });

    const sparseSetConeBoth = (): void =>
      bothSides((dir) => runGit(['-C', dir, 'sparse-checkout', 'set', '--cone', 'b']));
  });

  describe('sparse-checkout verbs over a config they cannot write', () => {
    const fileOf = (dir: string, name: string): string | undefined => {
      const file = join(dir, '.git', name);
      return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
    };
    const stateOf = (dir: string) => ({
      config: fileOf(dir, 'config'),
      worktreeConfig: fileOf(dir, 'config.worktree'),
      patterns: fileOf(dir, 'info/sparse-checkout'),
      tags: storedTagView(dir),
      files: listing(dir),
    });
    const append = (name: string, text: string): void =>
      bothSides((dir) => writeFileSync(join(dir, '.git', name), text, { flag: 'a' }));
    const hold = (name: string): void => {
      append('config', '[core]\n\tconfigLockTimeout = 0\n');
      bothSides((dir) => writeFileSync(join(dir, '.git', `${name}.lock`), ''));
    };
    const sparseSetCone = (): void =>
      bothSides((dir) => runGit(['-C', dir, 'sparse-checkout', 'set', '--cone', 'b']));

    interface Verb {
      readonly args: ReadonlyArray<string>;
      readonly run: (repo: Repository) => Promise<unknown>;
    }
    const setCone: Verb = {
      args: ['set', '--cone', 'b'],
      run: (repo) => repo.sparseCheckout.set({ patterns: ['b'], cone: true }),
    };
    const setNoMode: Verb = {
      args: ['set', 'b'],
      run: (repo) => repo.sparseCheckout.set({ patterns: ['b'] }),
    };
    const setNoCone: Verb = {
      args: ['set', '--no-cone', '/b/'],
      run: (repo) => repo.sparseCheckout.set({ patterns: ['/b/'], cone: false }),
    };
    const addA: Verb = {
      args: ['add', 'a'],
      run: (repo) => repo.sparseCheckout.add({ patterns: ['a'] }),
    };
    const reapply: Verb = { args: ['reapply'], run: (repo) => repo.sparseCheckout.reapply() };
    const disable: Verb = { args: ['disable'], run: (repo) => repo.sparseCheckout.disable() };

    interface UnwritableRow {
      readonly label: string;
      readonly prepare: () => void;
      readonly verb: Verb;
      readonly exitCode: number;
      readonly refusal: string | undefined;
    }
    const goesOn = (label: string, verb: Verb): UnwritableRow => ({
      label,
      prepare: () => {
        sparseSetCone();
        hold('config.worktree');
      },
      verb,
      exitCode: 0,
      refusal: undefined,
    });
    const refused = (label: string, verb: Verb): UnwritableRow => ({
      ...goesOn(label, verb),
      exitCode: 1,
      refusal: 'RESOURCE_LOCKED',
    });
    const ROWS: ReadonlyArray<UnwritableRow> = [
      {
        label: 'a first set with the config locked',
        prepare: () => hold('config'),
        verb: setCone,
        exitCode: 1,
        refusal: 'RESOURCE_LOCKED',
      },
      {
        label: 'a first set with config.worktree locked',
        prepare: () => hold('config.worktree'),
        verb: setCone,
        exitCode: 1,
        refusal: 'RESOURCE_LOCKED',
      },
      refused('a set in the same mode with config.worktree locked', setCone),
      goesOn('a set that names no mode with config.worktree locked', setNoMode),
      goesOn('an add with config.worktree locked', addA),
      goesOn('a reapply with config.worktree locked', reapply),
      refused('a set in the other mode with config.worktree locked', setNoCone),
      refused('a disable with config.worktree locked', disable),
      {
        label: 'a set in the other mode over core.sparseCheckout held twice',
        prepare: () => {
          sparseSetCone();
          append('config.worktree', '\tsparseCheckout = true\n');
        },
        verb: setNoCone,
        exitCode: 1,
        refusal: 'CONFIG_MULTIPLE_VALUES',
      },
      {
        label: 'a first set over extensions.worktreeConfig held twice',
        prepare: () =>
          append('config', '[extensions]\n\tworktreeConfig = false\n\tworktreeConfig = false\n'),
        verb: setCone,
        exitCode: 1,
        refusal: 'CONFIG_MULTIPLE_VALUES',
      },
    ];

    describe.each(ROWS)('Given $label', ({ prepare, verb, exitCode, refusal }) => {
      describe('When both tools run', () => {
        it('Then both end the same way and leave the same files', async () => {
          // Arrange
          prepare();
          const expected = tryRunGitWithExit(['-C', pair.peer, 'sparse-checkout', ...verb.args]);
          const repo = await openRepository({ cwd: pair.ours });
          const sut = verb.run;

          // Act
          let result: string | undefined;
          try {
            await sut(repo);
          } catch (error) {
            result = (error as { readonly data: { readonly code: string } }).data.code;
          }

          // Assert
          expect(expected.exitCode).toBe(exitCode);
          expect(result).toBe(refusal);
          expect(stateOf(pair.ours)).toEqual(stateOf(pair.peer));
        });
      });
    });
  });
});
