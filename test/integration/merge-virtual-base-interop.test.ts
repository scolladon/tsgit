/**
 * Cross-tool interop — `merge` over the virtual merge base of every merge base. Both tools merge
 * byte-identical criss-cross histories under a pinned clock, so the merge commit, the index
 * stages, the work tree, MERGE_MSG, AUTO_MERGE, the reflog and the loose objects compare byte
 * for byte.
 *
 * @proves
 *   surface:        repo.merge.run
 *   bucket:         cross-tool-interop
 *   unique:         a merge of heads with several merge bases merges over git's virtual base, labels it and writes it as git does
 *   interopSurface: merge
 */
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { GIT_AVAILABLE, git, makePeerPair, type PeerPair, runGit } from './interop-helpers.js';
import { onDisk, stagesOf, twinState } from './merge-twin-fixtures.js';
import {
  buildHistory,
  type CommitSpec,
  crissCross,
  crissCrossWithTip,
  crossedOrdinarily,
  type HistorySpec,
  headReflogSubject,
  looseObjects,
  type MergeAttempt,
  type MergeRuns,
  mergeBoth,
  nestedCrissCross,
  newObjects,
  type Outcome,
  octopusTips,
  rootedPair,
  stageBlob,
  stageBlobId,
  threeBases,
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

interface Scenario {
  readonly spec: HistorySpec;
  readonly attempt: MergeAttempt;
  readonly checkout?: string;
}

const run = async ({ spec, attempt, checkout = 'main' }: Scenario): Promise<Ran> => {
  const pair = await makePeerPair('virtual-base');
  pairs.push(pair);
  await buildHistory(pair, spec, checkout);
  const before = looseObjects(pair.peer);
  const runs = await mergeBoth(pair, attempt);
  return { pair, runs, before };
};

/** Everything both tools leave behind is the same. */
const expectTwins = ({ pair }: Ran, unlabeled = false): void => {
  const stateOf = (dir: string) => {
    const state = twinState(dir);
    return unlabeled
      ? {
          ...state,
          files: Object.fromEntries(
            Object.entries(state.files).map(([name, text]) => [
              name,
              text?.replace(/^([<>]{7}) .*$/gm, '$1'),
            ]),
          ),
        }
      : state;
  };
  expect(stateOf(pair.ours)).toEqual(stateOf(pair.peer));
  expect(headReflogSubject(pair.ours)).toBe(headReflogSubject(pair.peer));
};

const withConfig = (
  spec: HistorySpec,
  ...config: ReadonlyArray<readonly [key: string, value: string]>
): HistorySpec => ({ ...spec, config: [...(spec.config ?? []), ...config] });

const withFile = (spec: HistorySpec, name: string, content: string): HistorySpec => ({
  ...spec,
  commits: spec.commits.map(
    (commit): CommitSpec =>
      'sameTreeAs' in commit.files
        ? commit
        : { ...commit, files: { ...commit.files, [name]: content } },
  ),
});

/** git-merge-one-file reads the empty blob a baseless add/add merges over, so the store must hold it. */
const storeEmptyBlob = (peer: string): void => {
  runGit(['-C', peer, 'hash-object', '-w', '--stdin'], { input: '' });
};

const DIRECTIONS = {
  main: { checkout: 'main', rev: 'dev' },
  dev: { checkout: 'dev', rev: 'main' },
} as const;

const NUL_BASE = '\0base\n';
const framed = (middle: string): string => `1\n${middle}3\n`;
const innerPair = (first: string, second: string): string =>
  framed(
    `<<<<<<<<< Temporary merge branch 1\n${first}\n=========\n${second}\n>>>>>>>>> Temporary merge branch 2\n`,
  );

describe.skipIf(!GIT_AVAILABLE)('merge interop — the virtual merge base', () => {
  describe('Given a criss-cross whose merge bases differ on one file', () => {
    describe.each([
      ['H1', 'M-older', 'main', 'text'],
      ['H2', 'M-older', 'dev', 'text'],
      ['H3', 'D-older', 'main', 'text'],
      ['H4', 'D-older', 'dev', 'text'],
      ['H5', 'M-older', 'main', 'binary'],
      ['H6', 'M-older', 'dev', 'binary'],
      ['H7', 'D-older', 'main', 'binary'],
      ['H8', 'D-older', 'dev', 'binary'],
    ] as const)('%s: %s bases, merging on %s, %s', (_row, order, direction, kind) => {
      const { checkout, rev } = DIRECTIONS[direction];
      const older = order === 'M-older' ? 'M' : 'D';
      const newer = order === 'M-older' ? 'D' : 'M';

      it('Then both tools conflict over the virtual base with the same state', async () => {
        // Arrange
        const scenario = { spec: crissCross(kind, order), attempt: { rev }, checkout };

        // Act
        const sut = await run(scenario);

        // Assert
        expect(sut.runs).toEqual({ exitCode: 1, outcome: 'conflict' });
        expect(stagesOf(sut.pair.peer, 'f')).toBe('123');
        expectTwins(sut);
      });

      it('Then stage 1 is the virtual base git writes', async () => {
        // Arrange
        const scenario = { spec: crissCross(kind, order), attempt: { rev }, checkout };

        // Act
        const sut = await run(scenario);

        // Assert
        const expected = kind === 'text' ? innerPair(older, newer) : NUL_BASE;
        expect(stageBlob(sut.pair.peer, 1, 'f')).toBe(expected);
        expect(stageBlob(sut.pair.ours, 1, 'f')).toBe(expected);
      });

      it('Then the work file is the outer merge of the heads', async () => {
        // Arrange
        const scenario = { spec: crissCross(kind, order), attempt: { rev }, checkout };
        const ours = direction === 'main' ? 'M' : 'D';
        const theirs = direction === 'main' ? 'D' : 'M';
        const expected =
          kind === 'text'
            ? `plain 1\n<<<<<<< HEAD\n${ours}\n=======\n${theirs}\n>>>>>>> ${rev}\n3\n`
            : `plain \0${ours}\n`;

        // Act
        const sut = await run(scenario);

        // Assert
        expect(onDisk(sut.pair.peer, 'f')).toBe(expected);
        expect(onDisk(sut.pair.ours, 'f')).toBe(expected);
      });
    });
  });

  describe('Given two bases whose crossed change one tip then undoes, removes or edits', () => {
    const outcomes = [
      ['O1', 'revert'],
      ['O2', 'delete'],
      ['O3', 'edit'],
    ] as const;
    describe.each(outcomes)('%s: %s', (_row, outcome: Outcome) => {
      describe.each([
        ['M-older', 'main', 'text'],
        ['M-older', 'dev', 'text'],
        ['D-older', 'main', 'text'],
        ['D-older', 'dev', 'text'],
        ['M-older', 'main', 'binary'],
        ['M-older', 'dev', 'binary'],
        ['D-older', 'main', 'binary'],
        ['D-older', 'dev', 'binary'],
      ] as const)('%s bases, merging on %s, %s', (order, direction, kind) => {
        it('Then both tools merge cleanly to the same commit and state', async () => {
          // Arrange
          const { checkout, rev } = DIRECTIONS[direction];
          const scenario = {
            spec: crossedOrdinarily(kind, order, outcome),
            attempt: { rev },
            checkout,
          };
          const settled = {
            revert: kind === 'text' ? 'plain 1\nbase\n3\n' : 'plain \0base\n',
            delete: undefined,
            edit: kind === 'text' ? 'plain 1\nY\n3\n' : 'plain \0Y\n',
          }[outcome];

          // Act
          const sut = await run(scenario);

          // Assert
          expect(sut.runs).toEqual({ exitCode: 0, outcome: 'merge' });
          expect(onDisk(sut.pair.peer, outcome === 'delete' ? 'n' : 'f')).toBe(settled);
          expect(headReflogSubject(sut.pair.peer)).toBe(
            `merge ${rev}: Merge made by the 'ort' strategy.`,
          );
          expectTwins(sut);
        });
      });
    });
  });

  describe('Given `-s resolve` over the crossed bases', () => {
    describe.each([
      ['T1', 'delete', 0, 'merge', undefined],
      ['T2', 'revert', 1, 'conflict', undefined],
      ['T3', 'edit', 0, 'merge', 'plain 1\nY\n3\n'],
    ] as const)('%s: the tip %ss', (_row, outcome, exitCode, kind, file) => {
      it('Then both tools answer as git does', async () => {
        // Arrange
        const scenario = {
          spec: { ...crossedOrdinarily('text', 'M-older', outcome), prepare: storeEmptyBlob },
          attempt: { rev: 'dev', strategy: 'resolve' },
        } as const;

        // Act
        const sut = await run(scenario);

        // Assert
        expect(sut.runs).toEqual({ exitCode, outcome: kind });
        // git-merge-one-file names its markers after temporary files
        expectTwins(sut, true);
        if (outcome === 'delete') expect(onDisk(sut.pair.peer, 'n')).toBeUndefined();
        if (outcome === 'revert') expect(stagesOf(sut.pair.peer, 'f')).toBe('23');
        if (file !== undefined) expect(onDisk(sut.pair.peer, 'f')).toBe(file);
        if (exitCode === 0) {
          expect(headReflogSubject(sut.pair.peer)).toBe(
            "merge dev: Merge made by the 'resolve' strategy.",
          );
        }
      });
    });
  });

  describe('Given three merge bases', () => {
    const NESTED = ([first, second, third]: readonly [string, string, string]): string =>
      framed(
        `<<<<<<<<< Temporary merge branch 1\n<<<<<<<<< Temporary merge branch 1\n${first}\n=========\n${second}\n>>>>>>>>> Temporary merge branch 2\n=========\n${third}\n>>>>>>>>> Temporary merge branch 2\n`,
      );
    const FOLD_DATES = {
      F1: { a: 1_700_000_003, b: 1_700_000_004, c: 1_700_000_002 },
      F2: { a: 1_700_000_003, b: 1_700_000_003, c: 1_700_000_003 },
    } as const;

    describe.each([
      ['F1', FOLD_DATES.F1, ['c', 'a', 'b']],
      ['F2', FOLD_DATES.F2, ['c', 'b', 'a']],
    ] as const)('%s: dated %j', (_row, dates, order) => {
      it('Then the bases fold oldest first, as in git', async () => {
        // Arrange
        const scenario = { spec: threeBases(dates), attempt: { rev: 'dev' } };

        // Act
        const sut = await run(scenario);

        // Assert
        expect(sut.runs).toEqual({ exitCode: 1, outcome: 'conflict' });
        expect(stageBlob(sut.pair.peer, 1, 'f')).toBe(NESTED(order));
        expectTwins(sut);
      });
    });

    describe('F3: F1 under diff3', () => {
      it('Then each fold labels its base with the abbreviated common ancestor', async () => {
        // Arrange
        const spec = withConfig(threeBases(FOLD_DATES.F1), ['merge.conflictStyle', 'diff3']);

        // Act
        const sut = await run({ spec, attempt: { rev: 'dev' } });

        // Assert
        const base = git(sut.pair.peer, 'rev-parse', '--short', 'at-O').trim();
        expect(stageBlob(sut.pair.peer, 1, 'f')).toContain(`||||||||| ${base}\nbase\n`);
        expectTwins(sut);
      });
    });
  });

  describe('Given merge bases that are criss-crossed themselves', () => {
    const DATED = { b1: 1_700_000_002, a1: 1_700_000_003, a3: 1_700_000_004, b3: 1_700_000_005 };

    describe('N1: dated bases', () => {
      it('Then the outer virtual base marks A3 against B3', async () => {
        // Arrange
        const scenario = { spec: nestedCrissCross(DATED), attempt: { rev: 'dev' } };

        // Act
        const sut = await run(scenario);

        // Assert
        expect(sut.runs).toEqual({ exitCode: 1, outcome: 'conflict' });
        expect(stageBlob(sut.pair.peer, 1, 'f')).toBe(innerPair('A3', 'B3'));
        expectTwins(sut);
      });
    });

    describe('N2: N1 under diff3', () => {
      it('Then the inner virtual base is a deeper block inside the outer one', async () => {
        // Arrange
        const spec = withConfig(nestedCrissCross(DATED), ['merge.conflictStyle', 'diff3']);

        // Act
        const sut = await run({ spec, attempt: { rev: 'dev' } });

        // Assert
        const base = git(sut.pair.peer, 'rev-parse', '--short', 'at-O').trim();
        const stageOne = stageBlob(sut.pair.peer, 1, 'f');
        expect(stageOne).toContain(
          `<<<<<<<<<<< Temporary merge branch 1\nB1\n||||||||||| ${base}\nbase\n===========\nA1\n>>>>>>>>>>> Temporary merge branch 2\n`,
        );
        expect(stageOne).toContain('||||||||| merged common ancestors\n');
        expectTwins(sut);
      });
    });
  });

  describe('Given merge bases that are unrelated roots', () => {
    describe('E1: the heads cross two roots', () => {
      it('Then the virtual base is the two roots marked against each other', async () => {
        // Arrange
        const scenario = { spec: rootedPair(true), attempt: { rev: 'dev' } };

        // Act
        const sut = await run(scenario);

        // Assert
        expect(sut.runs).toEqual({ exitCode: 1, outcome: 'conflict' });
        expect(stageBlob(sut.pair.peer, 1, 'f')).toBe(
          '1\n<<<<<<<<< Temporary merge branch 1\nR1\n=========\nR2\n>>>>>>>>> Temporary merge branch 2\n3\n',
        );
        expectTwins(sut);
      });
    });

    describe('E2: E1 under diff3', () => {
      it('Then the virtual base names the empty tree as its own base', async () => {
        // Arrange
        const spec = withConfig(rootedPair(true), ['merge.conflictStyle', 'diff3']);

        // Act
        const sut = await run({ spec, attempt: { rev: 'dev' } });

        // Assert
        expect(stageBlob(sut.pair.peer, 1, 'f')).toContain('||||||||| empty tree\n');
        expectTwins(sut);
      });
    });

    describe('E3: a plain unrelated merge under diff3', () => {
      it('Then the base label is the empty tree', async () => {
        // Arrange
        const spec = withConfig(rootedPair(false), ['merge.conflictStyle', 'diff3']);
        const attempt = { rev: 'dev', allowUnrelated: true };

        // Act
        const sut = await run({ spec, attempt });

        // Assert
        expect(sut.runs).toEqual({ exitCode: 1, outcome: 'conflict' });
        expect(onDisk(sut.pair.peer, 'f')).toContain('||||||| empty tree\n');
        expectTwins(sut);
      });
    });
  });

  describe('Given the criss-cross H1 under another conflict style or a merge driver', () => {
    describe.each([
      ['L1', 'diff3'],
      ['L2', 'zdiff3'],
    ] as const)('%s: merge.conflictStyle=%s', (_row, style) => {
      it('Then the outer markers name the merged common ancestors above the inner ones', async () => {
        // Arrange
        const spec = withConfig(crissCross('text', 'M-older'), ['merge.conflictStyle', style]);

        // Act
        const sut = await run({ spec, attempt: { rev: 'dev' } });

        // Assert
        const base = git(sut.pair.peer, 'rev-parse', '--short', 'at-O').trim();
        const worked = onDisk(sut.pair.peer, 'f');
        expect(worked).toContain('||||||| merged common ancestors\n');
        expect(stageBlob(sut.pair.peer, 1, 'f')).toContain(`||||||||| ${base}\n`);
        expectTwins(sut);
      });
    });

    describe('L3: a driver that logs its labels and conflicts', () => {
      const LOGGING =
        'echo L=%L S=%S X=%X Y=%Y >> "../$(basename "$PWD").drv"; echo DRV > %A; exit 1';
      const logOf = (dir: string): string => readFileSync(`${dir}.drv`, 'utf8');

      it('Then the inner and the outer call carry the same labels in both tools', async () => {
        // Arrange
        const spec = withConfig(
          withFile(crissCross('text', 'M-older'), '.gitattributes', 'f merge=drv\n'),
          ['merge.drv.driver', LOGGING],
        );

        // Act
        const sut = await run({ spec, attempt: { rev: 'dev' } });

        // Assert
        const lines = logOf(sut.pair.peer).trim().split('\n');
        expect(lines[0]).toMatch(
          /^L=9 S=[0-9a-f]{7} X=Temporary merge branch 1 Y=Temporary merge branch 2$/,
        );
        expect(lines[1]).toBe('L=7 S=merged common ancestors X=HEAD Y=dev');
        expect(sut.runs).toEqual({ exitCode: 1, outcome: 'conflict' });
        expect(logOf(sut.pair.ours)).toBe(logOf(sut.pair.peer));
        expectTwins(sut);
      });
    });
  });

  describe('Given the strategy options over the criss-cross', () => {
    describe.each([
      ['X1', 'theirs', 'D'],
      ['X2', 'ours', 'M'],
    ] as const)('%s: -X %s', (_row, option, winner) => {
      describe.each(['text', 'binary'] as const)('%s', (kind) => {
        it('Then the inner merge ignores the option and the outer one takes the side', async () => {
          // Arrange
          const scenario = {
            spec: crissCross(kind, 'M-older'),
            attempt: { rev: 'dev', options: [option] },
          };
          const expected = kind === 'text' ? `plain 1\n${winner}\n3\n` : `plain \0${winner}\n`;

          // Act
          const sut = await run(scenario);

          // Assert
          expect(sut.runs).toEqual({ exitCode: 0, outcome: 'merge' });
          expect(onDisk(sut.pair.peer, 'f')).toBe(expected);
          expectTwins(sut);
        });
      });
    });
  });

  describe('Given the conflicted criss-cross H1', () => {
    const conflicted = (): Promise<Ran> =>
      run({ spec: crissCross('text', 'M-older'), attempt: { rev: 'dev' } });

    it('S1: AUTO_MERGE holds the outer 7-char markers', async () => {
      // Arrange / Act
      const sut = await conflicted();

      // Assert
      const marked = git(sut.pair.peer, 'show', 'AUTO_MERGE:f');
      expect(marked).toBe('1\n<<<<<<< HEAD\nM\n=======\nD\n>>>>>>> dev\n3\n');
      expect(git(sut.pair.ours, 'show', 'AUTO_MERGE:f')).toBe(marked);
    });

    it('S2: MERGE_MSG lists the conflict as git does', async () => {
      // Arrange / Act
      const sut = await conflicted();

      // Assert
      const message = twinState(sut.pair.peer).message;
      expect(message).toBe("Merge branch 'dev'\n\n# Conflicts:\n#\tf\n");
      expect(twinState(sut.pair.ours).message).toBe(message);
    });

    it('S3: the new loose objects are blobs and trees, never a commit, and the same in both', async () => {
      // Arrange / Act
      const sut = await conflicted();

      // Assert
      const fresh = newObjects(sut.pair.peer, sut.before);
      const kinds = fresh.map((id) => git(sut.pair.peer, 'cat-file', '-t', id).trim());
      expect(kinds.filter((kind) => kind === 'commit')).toEqual([]);
      expect(kinds.sort()).toEqual(['blob', 'blob', 'tree', 'tree']);
      expect(newObjects(sut.pair.ours, sut.before)).toEqual(fresh);
    });
  });

  describe('Given a commit-graph over the criss-cross', () => {
    describe.each([
      ['H1', 'M-older', '24e2456'],
      ['H3', 'D-older', '7af5670'],
    ] as const)('U7 (%s): %s bases', (_row, order, stageOne) => {
      it('Then the walk over the graph folds the same base', async () => {
        // Arrange
        const spec: HistorySpec = {
          ...crissCross('text', order),
          prepare: (peer) => git(peer, 'commit-graph', 'write', '--reachable'),
        };

        // Act
        const sut = await run({ spec, attempt: { rev: 'dev' } });

        // Assert
        expect(sut.runs).toEqual({ exitCode: 1, outcome: 'conflict' });
        expect(stageBlobId(sut.pair.peer, 1, 'f').startsWith(stageOne)).toBe(true);
        expectTwins(sut);
      });
    });
  });

  describe('Given merge bases whose own bases tie on every date', () => {
    const EQUAL = { b1: 1_700_000_002, a1: 1_700_000_002, a3: 1_700_000_002, b3: 1_700_000_002 };
    const graphed = (spec: HistorySpec): HistorySpec => ({
      ...spec,
      prepare: (peer) => git(peer, 'commit-graph', 'write', '--reachable'),
    });
    const cells = (spec: () => HistorySpec) => [
      ['without a commit-graph', spec] as const,
      ['with a commit-graph', () => graphed(spec())] as const,
    ];

    describe.each(
      cells(() => withConfig(nestedCrissCross(EQUAL), ['merge.conflictStyle', 'diff3'])),
    )('U8: the two-round criss-cross, %s', (_graph, spec) => {
      it('Then the nested fold takes git branch 1, B3', async () => {
        // Arrange
        const scenario = { spec: spec(), attempt: { rev: 'dev' } };

        // Act
        const sut = await run(scenario);

        // Assert
        expect(sut.runs).toEqual({ exitCode: 1, outcome: 'conflict' });
        expect(stageBlob(sut.pair.peer, 1, 'f')).toContain(
          '<<<<<<<<< Temporary merge branch 1\nB3\n||||||||| merged common ancestors\n<<<<<<<<<<< Temporary merge branch 1\nA1\n',
        );
        expectTwins(sut);
      });
    });

    describe.each(['112', '121', '211', '221'])('U8: three octopus bases %s', (digits) => {
      describe.each(cells(() => octopusTips(digits)))('%s', (_graph, spec) => {
        it('Then both tools fold the three bases to the same virtual base', async () => {
          // Arrange
          const scenario = { spec: spec(), attempt: { rev: 'dev' } };

          // Act
          const sut = await run(scenario);

          // Assert
          expect(sut.runs).toEqual({ exitCode: 1, outcome: 'conflict' });
          expectTwins(sut);
        });
      });
    });
  });

  describe('Given a history that is not a criss-cross', () => {
    it('G1: a head ahead of ours fast-forwards even with a criss-cross behind it', async () => {
      // Arrange
      const scenario = { spec: crissCrossWithTip(), attempt: { rev: 'ahead' } };

      // Act
      const sut = await run(scenario);

      // Assert
      expect(sut.runs).toEqual({ exitCode: 0, outcome: 'fast-forward' });
      expectTwins(sut);
    });

    it('G2: a head behind ours is already up to date', async () => {
      // Arrange
      const scenario = { spec: crissCrossWithTip(), attempt: { rev: 'behind' }, checkout: 'ahead' };

      // Act
      const sut = await run(scenario);

      // Assert
      expect(sut.runs).toEqual({ exitCode: 0, outcome: 'up-to-date' });
      expectTwins(sut);
    });

    it('G3: unrelated histories are refused', async () => {
      // Arrange
      const scenario = { spec: rootedPair(false), attempt: { rev: 'dev' } };

      // Act
      const sut = await run(scenario);

      // Assert
      expect(sut.runs).toEqual({ exitCode: 128, outcome: 'UNRELATED_HISTORIES' });
      expectTwins(sut);
    });

    it('G4: unrelated histories merge when allowed, with no stage 1', async () => {
      // Arrange
      const scenario = { spec: rootedPair(false), attempt: { rev: 'dev', allowUnrelated: true } };

      // Act
      const sut = await run(scenario);

      // Assert
      expect(sut.runs).toEqual({ exitCode: 1, outcome: 'conflict' });
      expect(stagesOf(sut.pair.peer, 'f')).toBe('23');
      expectTwins(sut);
    });
  });
});
