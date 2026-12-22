/**
 * Cross-tool interop — conflict-marker size + per-operation labels. Builds the
 * same diverged graph in a canonical-git peer and a tsgit repo, runs the
 * conflicting operation on both, and asserts the conflicted working-tree file
 * (and a recording driver's captured placeholders) agree byte-for-byte. This
 * pins, against real git:
 *  - the `conflict-marker-size` gitattributes value → built-in marker run length,
 *  - the merge-driver `%L` / `%S` / `%X` / `%Y` placeholder values,
 *  - the `<<<<<<<` / `>>>>>>>` labels for merge, cherry-pick, revert, rebase, stash.
 *
 * @proves
 *   surface:        repo.merge.run
 *   bucket:         cross-tool-interop
 *   unique:         conflict-marker size + labels match git across operations
 *   interopSurface: merge
 */
import { readFile, writeFile } from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AuthorIdentity } from '../../src/domain/objects/index.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import {
  findObjectWithPrefix,
  GIT_AVAILABLE,
  git,
  hashBlob,
  makePeerPair,
  type PeerPair,
  packTinyBlobs,
  runGit,
  runGitEnv,
  tryRunGit,
} from './interop-helpers.js';
import { autoMergeOf } from './merge-twin-fixtures.js';
import { withFixedClock } from './no-commit-state-fixtures.js';
import { buildHistory, EPOCH, mergeBoth, nestedCrissCross } from './virtual-base-fixtures.js';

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

const ROW_TIMEOUT = 60_000;
/** The smallest packed count at which git's automatic length leaves 7 for 8. */
const PACKED_FOR_EIGHT = 16_384;
/** A diff3 base line of a single commit, nested blocks included. */
const BASE_LINE = /^\|{7,} ([0-9a-f]+)$/gm;

/** A diff3 base or closing line that names the replayed commit. */
const COMMIT_LABEL_LINE = /^(?:\|{7}|>{7}) (?:parent of )?([0-9a-f]+) \(.*\)$/gm;

const baseLabels = (text: string): string[] =>
  [...text.matchAll(BASE_LINE)].map(([, id = '']) => id);

const packedCount = (dir: string): number =>
  Number(/^in-pack: (\d+)$/m.exec(git(dir, 'count-objects', '-v'))?.[1]);

describe.skipIf(!GIT_AVAILABLE)('conflict-marker size + label interop', () => {
  let pair: PeerPair;
  let repo: Repository;

  beforeEach(async () => {
    pair = await makePeerPair('marker-labels');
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

  const read = (dir: string, rel: string): Promise<string> => readFile(path.join(dir, rel), 'utf8');
  const reopen = async (): Promise<void> => {
    await repo.dispose();
    repo = await openRepository({ cwd: pair.ours });
  };

  /** base/theirs/ours each whole-file-different on the named path. */
  const divergeBranch = async (attributes: string): Promise<void> => {
    await writeBoth('.gitattributes', attributes);
    await writeBoth('data.txt', 'l1\nl2\n');
    await commitBoth('base', ['.gitattributes', 'data.txt']);
    await branchBoth('feature');
    await writeBoth('data.txt', 'l1\nFEATURE\n');
    await commitBoth('feature change', ['data.txt']);
    await checkoutBoth('main');
    await writeBoth('data.txt', 'l1\nMAIN\n');
    await commitBoth('main change', ['data.txt']);
  };

  describe('Given a conflicting merge with conflict-marker-size=15', () => {
    describe('When merging the feature branch on both tools', () => {
      it('Then the 15-char markers and HEAD / rev labels match git byte-for-byte', async () => {
        // Arrange
        await divergeBranch('data.txt conflict-marker-size=15\n');

        // Act
        tryRunGit(['-C', pair.peer, 'merge', '--no-ff', '-m', 'm', 'feature'], { env: COMMIT_ENV });
        const result = await repo.merge.run({ rev: 'feature', message: 'm', author: AUTHOR });

        // Assert
        expect(result.kind).toBe('conflict');
        const ours = await read(pair.ours, 'data.txt');
        expect(ours).toBe(await read(pair.peer, 'data.txt'));
        expect(ours).toContain(`${'<'.repeat(15)} HEAD\n`);
        expect(ours).toContain(`${'>'.repeat(15)} feature\n`);
      });
    });
  });

  describe('Given a merge driver capturing %L %S %X %Y with conflict-marker-size=9', () => {
    describe('When merging on both tools', () => {
      it('Then the driver receives identical placeholder values, matching git', async () => {
        // Arrange — record placeholders to ph.txt then conflict (exit non-zero).
        // No `;`/`#`/`"` in the command: git stores it unquoted, both tools read it alike.
        for (const dir of [pair.peer, pair.ours]) {
          runGit(['-C', dir, 'config', 'merge.cap.driver', 'echo %L-%S-%X-%Y > ph.txt && false']);
        }
        await divergeBranch('data.txt merge=cap conflict-marker-size=9\n');
        await reopen();

        // Act
        tryRunGit(['-C', pair.peer, 'merge', '--no-ff', '-m', 'm', 'feature'], { env: COMMIT_ENV });
        await repo.merge.run({ rev: 'feature', message: 'm', author: AUTHOR });

        // Assert
        const ours = await read(pair.ours, 'ph.txt');
        expect(ours).toBe(await read(pair.peer, 'ph.txt'));
        expect(ours.trim()).toMatch(/^9-[0-9a-f]{7}-HEAD-feature$/);
      });
    });
  });

  const inBoth = (act: (dir: string) => void): void => {
    act(pair.peer);
    act(pair.ours);
  };

  const configureBoth = async (
    entries: ReadonlyArray<readonly [string, string]>,
  ): Promise<void> => {
    inBoth((dir) => {
      for (const [key, value] of entries) git(dir, 'config', key, value);
    });
    await reopen();
  };

  const useDiff3 = (abbrev?: string): Promise<void> =>
    configureBoth([
      ['merge.conflictStyle', 'diff3'],
      ['commit.gpgsign', 'false'],
      ...(abbrev === undefined ? [] : [['core.abbrev', abbrev] as const]),
    ]);

  const packBoth = (count: number): void => {
    inBoth((dir) => packTinyBlobs(dir, count));
    expect([packedCount(pair.peer), packedCount(pair.ours)]).toEqual([count, count]);
  };

  /** A loose blob whose id starts with `prefix`, written in both repositories. */
  const addRival = (prefix: string): string => {
    const rival = findObjectWithPrefix(prefix, (counter) => ({
      type: 'blob',
      body: `rival ${counter}\n`,
    }));
    inBoth((dir) => expect(hashBlob(dir, rival.body).startsWith(prefix)).toBe(true));
    return hashBlob(pair.peer, rival.body);
  };

  /** Moves a loose object into a pack of its own, in both repositories. */
  const packAlone = (id: string): void => {
    inBoth((dir) => {
      runGit(['-C', dir, 'pack-objects', '-q', '.git/objects/pack/pack'], { input: `${id}\n` });
      git(dir, 'prune-packed', '-q');
      expect(packedCount(dir)).toBe(1);
    });
  };

  const addRivalOfBase = (): void => {
    addRival(git(pair.peer, 'merge-base', 'main', 'feature').slice(0, 4));
  };

  describe.each([
    { state: 'core.abbrev=12', abbrev: '12', arrange: () => {}, length: 12 },
    { state: 'core.abbrev=no', abbrev: 'no', arrange: () => {}, length: 40 },
    { state: 'core.abbrev=4', abbrev: '4', arrange: () => {}, length: 4 },
    {
      state: 'core.abbrev=4 and a loose object sharing 4 digits with the base',
      abbrev: '4',
      arrange: addRivalOfBase,
      length: 5,
    },
    {
      state: 'core.abbrev unset and 16383 packed objects',
      abbrev: undefined,
      arrange: () => packBoth(PACKED_FOR_EIGHT - 1),
      length: 7,
    },
    {
      state: 'core.abbrev unset and 16384 packed objects',
      abbrev: undefined,
      arrange: () => packBoth(PACKED_FOR_EIGHT),
      length: 8,
    },
  ])('Given a conflicting merge under diff3 with $state', ({ abbrev, arrange, length }) => {
    describe('When merging the feature branch on both tools', () => {
      it(
        `Then both label the base with ${length} characters`,
        async () => {
          // Arrange
          await divergeBranch('# no attributes\n');
          await useDiff3(abbrev);
          arrange();

          // Act
          tryRunGit(['-C', pair.peer, 'merge', '--no-ff', '-m', 'm', 'feature'], {
            env: COMMIT_ENV,
          });
          const result = await repo.merge.run({ rev: 'feature', message: 'm', author: AUTHOR });

          // Assert
          expect(result.kind).toBe('conflict');
          const theirs = await read(pair.peer, 'data.txt');
          expect(baseLabels(theirs).map((label) => label.length)).toEqual([length]);
          expect(await read(pair.ours, 'data.txt')).toBe(theirs);
          expect(autoMergeOf(pair.ours)).toBe(autoMergeOf(pair.peer));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a criss-cross of two rounds with core.abbrev=12 under diff3', () => {
    describe('When merging dev on both tools', () => {
      it(
        'Then the base label of the nested virtual base has 12 characters on both',
        async () => {
          // Arrange
          await buildHistory(pair, {
            ...nestedCrissCross({
              b1: EPOCH + 2,
              a1: EPOCH + 3,
              a3: EPOCH + 4,
              b3: EPOCH + 5,
            }),
            config: [
              ['merge.conflictStyle', 'diff3'],
              ['commit.gpgsign', 'false'],
              ['core.abbrev', '12'],
            ],
          });

          // Act
          const runs = await mergeBoth(pair, { rev: 'dev' });

          // Assert
          expect(runs).toEqual({ exitCode: 1, outcome: 'conflict' });
          const theirs = await read(pair.peer, 'f');
          expect(baseLabels(theirs).map((label) => label.length)).toEqual([12]);
          expect(await read(pair.ours, 'f')).toBe(theirs);
          expect(autoMergeOf(pair.ours)).toBe(autoMergeOf(pair.peer));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a merge driver capturing %S with core.abbrev=12', () => {
    describe('When merging on both tools', () => {
      it('Then the driver receives the 12-character base label git passes', async () => {
        // Arrange
        inBoth((dir) => git(dir, 'config', 'merge.cap.driver', 'echo %S > ph.txt && false'));
        await divergeBranch('data.txt merge=cap\n');
        await configureBoth([['core.abbrev', '12']]);

        // Act
        tryRunGit(['-C', pair.peer, 'merge', '--no-ff', '-m', 'm', 'feature'], { env: COMMIT_ENV });
        await repo.merge.run({ rev: 'feature', message: 'm', author: AUTHOR });

        // Assert
        const theirs = await read(pair.peer, 'ph.txt');
        expect(theirs.trim()).toMatch(/^[0-9a-f]{12}$/);
        expect(await read(pair.ours, 'ph.txt')).toBe(theirs);
      });
    });
  });

  describe('Given a conflicting cherry-pick', () => {
    describe('When picking the feature commit on both tools', () => {
      it('Then the markers are labelled HEAD and the picked commit, matching git', async () => {
        // Arrange
        await divergeBranch('# no attributes\n');
        const feat = git(pair.peer, 'rev-parse', 'feature').trim();

        // Act
        tryRunGit(['-C', pair.peer, 'cherry-pick', 'feature'], {
          env: COMMIT_ENV,
        });
        await repo.cherryPick.run({ commits: ['feature'] });

        // Assert
        const ours = await read(pair.ours, 'data.txt');
        expect(ours).toBe(await read(pair.peer, 'data.txt'));
        expect(ours).toContain('<<<<<<< HEAD\n');
        expect(ours).toContain(`>>>>>>> ${feat.slice(0, 7)} (feature change)\n`);
      });
    });
  });

  describe('Given a conflicting revert', () => {
    describe('When reverting the middle commit on both tools', () => {
      it('Then the markers are labelled HEAD and the parent of the reverted commit', async () => {
        // Arrange — c1 base, c2 edits the line, c3 edits it again (revert c2 conflicts).
        await writeBoth('data.txt', 'a\nb\nc\n');
        await commitBoth('c1', ['data.txt']);
        await writeBoth('data.txt', 'a\nX\nc\n');
        await commitBoth('c2 mid', ['data.txt']);
        await writeBoth('data.txt', 'a\nY\nc\n');
        await commitBoth('c3 top', ['data.txt']);
        const c2 = git(pair.peer, 'rev-parse', 'HEAD~1').trim();

        // Act
        tryRunGit(['-C', pair.peer, '-c', 'core.editor=true', 'revert', '--no-edit', c2], {
          env: COMMIT_ENV,
        });
        await repo.revert.run({ commits: [c2] });

        // Assert
        const ours = await read(pair.ours, 'data.txt');
        expect(ours).toBe(await read(pair.peer, 'data.txt'));
        expect(ours).toContain('<<<<<<< HEAD\n');
        expect(ours).toContain(`>>>>>>> parent of ${c2.slice(0, 7)} (c2 mid)\n`);
      });
    });
  });

  describe('Given a conflicting rebase', () => {
    describe('When rebasing the topic onto main on both tools', () => {
      it('Then the markers are labelled HEAD and the replayed commit, matching git', async () => {
        // Arrange
        await divergeBranch('# no attributes\n');
        const feat = git(pair.peer, 'rev-parse', 'feature').trim();
        await checkoutBoth('feature');

        // Act
        tryRunGit(['-C', pair.peer, 'rebase', 'main'], {
          env: COMMIT_ENV,
        });
        await repo.rebase.run({ upstream: 'main' });

        // Assert
        const ours = await read(pair.ours, 'data.txt');
        expect(ours).toBe(await read(pair.peer, 'data.txt'));
        expect(ours).toContain('<<<<<<< HEAD\n');
        expect(ours).toContain(`>>>>>>> ${feat.slice(0, 7)} (feature change)\n`);
      });
    });
  });

  describe('Given a conflicting stash apply', () => {
    describe('When the working tree diverged on the stashed path', () => {
      it('Then the markers read Updated upstream / Stashed changes, matching git', async () => {
        // Arrange
        await writeBoth('data.txt', 'base\n');
        await commitBoth('base', ['data.txt']);
        await writeBoth('data.txt', 'stashed\n');
        runGit(['-C', pair.peer, 'stash'], { env: COMMIT_ENV });
        await repo.stash.push();
        await writeBoth('data.txt', 'current\n');
        await commitBoth('diverge', ['data.txt']);
        await reopen();

        // Act
        tryRunGit(['-C', pair.peer, 'stash', 'apply'], {
          env: COMMIT_ENV,
        });
        await repo.stash.apply();

        // Assert
        const ours = await read(pair.ours, 'data.txt');
        expect(ours).toBe(await read(pair.peer, 'data.txt'));
        expect(ours).toContain('<<<<<<< Updated upstream\n');
        expect(ours).toContain('>>>>>>> Stashed changes\n');
      });
    });
  });

  /** A labelled side of a diff3 conflict: the commit id git or tsgit wrote there. */
  const labelledIds = (text: string): string[] =>
    [...text.matchAll(COMMIT_LABEL_LINE)].map(([, id = '']) => id);

  /** One operation stopping on a conflict in `data.txt`. */
  interface Replay {
    readonly labelled: string;
    readonly run: () => Promise<void>;
  }

  const gitStops = (...args: ReadonlyArray<string>): void => {
    tryRunGit(['-C', pair.peer, ...args], { env: COMMIT_ENV });
  };

  const seedCherryPick = async (): Promise<Replay> => {
    await divergeBranch('# no attributes\n');
    return {
      labelled: git(pair.peer, 'rev-parse', 'feature').trim(),
      run: async () => {
        gitStops('cherry-pick', 'feature');
        await repo.cherryPick.run({ commits: ['feature'] });
      },
    };
  };

  /** c1 base, c2 edits the line, c3 edits it again: reverting c2 conflicts. */
  const seedRevert = async (): Promise<Replay> => {
    await writeBoth('data.txt', 'a\nb\nc\n');
    await commitBoth('c1', ['data.txt']);
    await writeBoth('data.txt', 'a\nX\nc\n');
    await commitBoth('c2 mid', ['data.txt']);
    await writeBoth('data.txt', 'a\nY\nc\n');
    await commitBoth('c3 top', ['data.txt']);
    const c2 = git(pair.peer, 'rev-parse', 'HEAD~1').trim();
    return {
      labelled: c2,
      run: async () => {
        gitStops('-c', 'core.editor=true', 'revert', '--no-edit', c2);
        await repo.revert.run({ commits: [c2] });
      },
    };
  };

  const seedRebase = async (): Promise<Replay> => {
    await divergeBranch('# no attributes\n');
    await checkoutBoth('feature');
    return {
      labelled: git(pair.peer, 'rev-parse', 'feature').trim(),
      run: async () => {
        gitStops('rebase', 'main');
        await repo.rebase.run({ upstream: 'main' });
      },
    };
  };

  const expectSameStop = async (): Promise<void> => {
    expect(await read(pair.ours, 'data.txt')).toBe(await read(pair.peer, 'data.txt'));
    expect(git(pair.ours, 'ls-files', '--stage')).toBe(git(pair.peer, 'ls-files', '--stage'));
    expect(autoMergeOf(pair.ours)).toBe(autoMergeOf(pair.peer));
  };

  const REPLAY_STATES: ReadonlyArray<{
    readonly state: string;
    readonly abbrev: string | undefined;
    readonly arrange: (labelled: string) => void;
    readonly length: number;
  }> = [
    { state: 'core.abbrev=12', abbrev: '12', arrange: () => {}, length: 12 },
    { state: 'core.abbrev=no', abbrev: 'no', arrange: () => {}, length: 40 },
    { state: 'core.abbrev=4', abbrev: '4', arrange: () => {}, length: 4 },
    {
      state: 'core.abbrev=4 and a loose object sharing 4 digits with the commit',
      abbrev: '4',
      arrange: (labelled) => {
        addRival(labelled.slice(0, 4));
      },
      length: 5,
    },
    {
      state: 'core.abbrev=4 and a packed object sharing 4 digits with the commit',
      abbrev: '4',
      arrange: (labelled) => packAlone(addRival(labelled.slice(0, 4))),
      length: 5,
    },
    {
      state: 'core.abbrev unset and 16384 packed objects',
      abbrev: undefined,
      arrange: () => packBoth(PACKED_FOR_EIGHT),
      length: 8,
    },
  ];

  describe.each([
    { operation: 'cherry-pick', seed: seedCherryPick },
    { operation: 'revert', seed: seedRevert },
    { operation: 'rebase', seed: seedRebase },
  ])('Given a conflicting $operation under diff3', ({ seed }) => {
    describe.each(REPLAY_STATES)('When run on both tools with $state', (row) => {
      it(
        `Then both label the commit with ${row.length} characters`,
        async () => {
          // Arrange
          const replay = await seed();
          const sut = replay.run;
          await useDiff3(row.abbrev);
          row.arrange(replay.labelled);
          await reopen();

          // Act
          await sut();

          // Assert
          const theirs = await read(pair.peer, 'data.txt');
          expect(labelledIds(theirs).map((id) => id.length)).toEqual([row.length, row.length]);
          await expectSameStop();
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a conflicting cherry-pick --no-commit with core.abbrev=12', () => {
    describe('When run on both tools', () => {
      it('Then both label the commit with 12 characters', async () => {
        // Arrange
        await divergeBranch('# no attributes\n');
        await useDiff3('12');

        // Act
        gitStops('cherry-pick', '-n', 'feature');
        await repo.cherryPick.run({ commits: ['feature'], noCommit: true });

        // Assert
        const theirs = await read(pair.peer, 'data.txt');
        expect(labelledIds(theirs).map((id) => id.length)).toEqual([12, 12]);
        await expectSameStop();
      });
    });
  });

  describe('Given a pick range whose second commit conflicts, with core.abbrev=12', () => {
    describe('When run on both tools', () => {
      it('Then the stop labels the second commit with 12 characters on both', async () => {
        // Arrange
        await writeBoth('data.txt', 'l1\nl2\n');
        await commitBoth('base', ['data.txt']);
        await branchBoth('feature');
        await writeBoth('a.txt', 'a\n');
        await commitBoth('clean change', ['a.txt']);
        await writeBoth('data.txt', 'l1\nFEATURE\n');
        await commitBoth('feature change', ['data.txt']);
        await checkoutBoth('main');
        await writeBoth('data.txt', 'l1\nMAIN\n');
        await commitBoth('main change', ['data.txt']);
        inBoth((dir) => {
          git(dir, 'config', 'user.name', AUTHOR.name);
          git(dir, 'config', 'user.email', AUTHOR.email);
        });
        await useDiff3('12');
        const picks = git(pair.peer, 'rev-list', '--reverse', 'main..feature').trim().split('\n');

        // Act
        gitStops('cherry-pick', ...picks);
        await withFixedClock(() => repo.cherryPick.run({ commits: picks }));

        // Assert
        const theirs = await read(pair.peer, 'data.txt');
        expect(labelledIds(theirs)).toEqual([picks[1]?.slice(0, 12), picks[1]?.slice(0, 12)]);
        await expectSameStop();
      });
    });
  });

  describe('Given a merge driver capturing %S %X %Y on a cherry-pick with core.abbrev=12', () => {
    describe('When run on both tools', () => {
      it('Then the driver receives the 12-character labels git passes', async () => {
        // Arrange
        inBoth((dir) =>
          git(dir, 'config', 'merge.cap.driver', "echo %S'|'%X'|'%Y > ph.txt && false"),
        );
        await divergeBranch('data.txt merge=cap\n');
        await configureBoth([['core.abbrev', '12']]);
        const feature = git(pair.peer, 'rev-parse', 'feature').trim().slice(0, 12);

        // Act
        gitStops('cherry-pick', 'feature');
        await repo.cherryPick.run({ commits: ['feature'] });

        // Assert
        const theirs = await read(pair.peer, 'ph.txt');
        expect(theirs).toContain(`parent of ${feature} (feature change)|HEAD|${feature} (`);
        expect(await read(pair.ours, 'ph.txt')).toBe(theirs);
      });
    });
  });

  describe('Given a conflicting stash apply with core.abbrev=12', () => {
    describe('When run on both tools', () => {
      it('Then the fixed labels hold no commit id and match git', async () => {
        // Arrange
        await writeBoth('data.txt', 'base\n');
        await commitBoth('base', ['data.txt']);
        await writeBoth('data.txt', 'stashed\n');
        runGit(['-C', pair.peer, 'stash'], { env: COMMIT_ENV });
        await repo.stash.push();
        await writeBoth('data.txt', 'current\n');
        await commitBoth('diverge', ['data.txt']);
        await useDiff3('12');

        // Act
        gitStops('stash', 'apply');
        await repo.stash.apply();

        // Assert
        const theirs = await read(pair.peer, 'data.txt');
        expect(theirs).toContain('||||||| Stash base\n');
        expect(await read(pair.ours, 'data.txt')).toBe(theirs);
      });
    });
  });
});
