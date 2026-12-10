/**
 * Cross-tool interop — a multi-commit cherry-pick or revert whose index refuses
 * the first replay (a staged change, an unmerged entry) still writes the
 * sequencer, as real git does: it is written before the first replay runs.
 * Refusals git raises before it writes the sequencer (a single commit, an
 * unresolvable revision, an unborn HEAD) leave nothing behind in either tool.
 *
 * @proves
 *   surface:        cherry-pick, revert
 *   bucket:         cross-tool-interop
 *   unique:         an index that refuses the first replay of a sequence leaves the same sequencer bytes in both tools
 *   interopSurface: sequencer
 */
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { errorDataCode } from '../../src/domain/error-data-code.js';
import { openRepository } from '../../src/index.node.js';
import {
  GIT_AVAILABLE,
  git,
  makePeerPair,
  type PeerPair,
  runGit,
  runGitEnv,
  tryRunGit,
  tryRunGitWithExit,
} from './interop-helpers.js';

const FIXED_DATE = '1700000000 +0000';

type Verb = 'cherry-pick' | 'revert';

const writeWork = (dir: string, rel: string, content: string): void => {
  writeFileSync(path.join(dir, rel), content);
};

const gitCommit = (dir: string, message: string): void => {
  runGit(['-C', dir, 'commit', '-q', '-m', message, '--author', 'Ada <ada@example.com>'], {
    env: { ...runGitEnv(), GIT_AUTHOR_DATE: FIXED_DATE, GIT_COMMITTER_DATE: FIXED_DATE },
  });
};

/** The sequencer files with the start HEAD named `<HEAD>` and the todo's oids cut to git's 7 characters. */
const sequencerOf = (dir: string): Readonly<Record<string, string>> | undefined => {
  const at = path.join(dir, '.git', 'sequencer');
  if (!existsSync(at)) return undefined;
  const head = git(dir, 'rev-parse', 'HEAD').trim();
  const normalised = (name: string): string => {
    const text = readFileSync(path.join(at, name), 'utf8');
    return name === 'todo'
      ? text.replace(/\b([0-9a-f]{7})[0-9a-f]{33}\b/g, '$1')
      : text.replaceAll(head, '<HEAD>');
  };
  return Object.fromEntries(
    readdirSync(at)
      .sort()
      .map((name) => [name, normalised(name)]),
  );
};

const TAG_FILES: Readonly<Record<string, string>> = { c1: 'f', c2: 'g', c3: 'h' };

/** `base` holds `f`, `g`, `h`, `u`; `c1` edits `f`, `c2` edits `g`; a cherry-pick runs from a branch back at `base`. */
const buildHistory = (
  dir: string,
  verb: Verb,
  tags: ReadonlyArray<string> = ['c1', 'c2'],
): ReadonlyArray<string> => {
  runGit(['init', '-q', '-b', 'main', dir]);
  git(dir, 'config', 'user.name', 'Ada');
  git(dir, 'config', 'user.email', 'ada@example.com');
  for (const file of ['f', 'g', 'h', 'u']) writeWork(dir, file, 'O\n');
  git(dir, 'add', '.');
  gitCommit(dir, 'base');
  for (const tag of tags) {
    const file = TAG_FILES[tag] as string;
    writeWork(dir, file, `${tag}\n`);
    git(dir, 'add', file);
    gitCommit(dir, tag);
    git(dir, 'tag', tag);
  }
  if (verb === 'cherry-pick') git(dir, 'checkout', '-q', '-b', 'target', `HEAD~${tags.length}`);
  return verb === 'cherry-pick' ? tags : [...tags].reverse();
};

const stageChange = (dir: string): void => {
  writeWork(dir, 'h', 'S\n');
  git(dir, 'add', 'h');
};

/** Two sides edit `u`; the merge's own state files go, leaving only the unmerged index entries. */
const leaveUnmergedEntry = (dir: string, alsoEdit: ReadonlyArray<string> = []): void => {
  const here = git(dir, 'rev-parse', '--abbrev-ref', 'HEAD').trim();
  git(dir, 'checkout', '-q', '-b', 'other', git(dir, 'rev-list', '--max-parents=0', 'main').trim());
  writeWork(dir, 'u', 'X\n');
  git(dir, 'commit', '-q', '-a', '-m', 'x', '--author', 'Ada <ada@example.com>');
  git(dir, 'checkout', '-q', here);
  writeWork(dir, 'u', 'Y\n');
  for (const file of alsoEdit) writeWork(dir, file, 'T\n');
  git(dir, 'add', 'u', ...alsoEdit);
  gitCommit(dir, 'y');
  tryRunGit(['-C', dir, 'merge', 'other']);
  for (const state of ['MERGE_HEAD', 'MERGE_MSG', 'MERGE_MODE'])
    rmSync(path.join(dir, '.git', state), { force: true });
};

describe.skipIf(!GIT_AVAILABLE)('sequence index refusal interop', () => {
  let pair: PeerPair;

  beforeEach(async () => {
    pair = await makePeerPair('sequence-index-refusal');
  });

  afterEach(async () => {
    await pair.dispose();
  });

  const bothRun = async (
    verb: Verb,
    prepare: (dir: string) => void,
    pick: (commits: ReadonlyArray<string>) => ReadonlyArray<string>,
    noCommit = false,
  ): Promise<{ gitExit: number; outcome: string | undefined; commits: ReadonlyArray<string> }> => {
    const names = buildHistory(pair.peer, verb);
    prepare(pair.peer);
    await cp(pair.peer, pair.ours, { recursive: true });
    const commits = pick(names.map((tag) => git(pair.peer, 'rev-parse', tag).trim()));
    const flags = noCommit ? ['-n'] : [];
    const gitRun = tryRunGitWithExit([
      '-C',
      pair.peer,
      '-c',
      'core.editor=true',
      verb,
      ...flags,
      ...commits,
    ]);
    const repo = await openRepository({ cwd: pair.ours });
    const outcome = await repo[verb === 'revert' ? 'revert' : 'cherryPick']
      .run({ commits, noCommit })
      .then(
        () => undefined,
        (error: unknown) => errorDataCode(error),
      );
    await repo.dispose();
    return { gitExit: gitRun.exitCode, outcome, commits };
  };

  const both = (commits: ReadonlyArray<string>) => commits;
  const first = (commits: ReadonlyArray<string>) => commits.slice(0, 1);

  const SEQUENCER_FILES = ['abort-safety', 'head', 'todo'];
  const NO_COMMIT_SEQUENCER_FILES = ['abort-safety', 'head', 'opts', 'todo'];
  const NO_COMMIT_OPTS = '[options]\n\tno-commit = true\n';

  describe.each(['cherry-pick', 'revert'] as const)('Given a %s of two commits', (verb) => {
    describe.each([
      { label: 'a staged change', prepare: stageChange, outcome: 'WORKING_TREE_DIRTY' },
      { label: 'an unmerged entry', prepare: leaveUnmergedEntry, outcome: 'WORKING_TREE_DIRTY' },
    ])('When the index holds $label', ({ prepare, outcome }) => {
      it('Then both tools refuse and keep the whole todo in the sequencer', async () => {
        // Arrange
        const sut = bothRun;

        // Act
        const result = await sut(verb, prepare, both);

        // Assert
        expect(result.gitExit).toBe(128);
        expect(result.outcome).toBe(outcome);
        expect(Object.keys(sequencerOf(pair.peer) ?? {})).toEqual(SEQUENCER_FILES);
        expect(sequencerOf(pair.ours)).toEqual(sequencerOf(pair.peer));
        expect(readFileSync(path.join(pair.peer, '.git', 'sequencer', 'todo'), 'utf8')).toContain(
          result.commits[1]?.slice(0, 7),
        );
      });
    });

    describe('When the index holds an unmerged entry and --no-commit replays both commits', () => {
      it('Then both tools refuse and keep the whole todo and the no-commit opts in the sequencer', async () => {
        // Arrange
        const sut = bothRun;

        // Act
        const result = await sut(verb, leaveUnmergedEntry, both, true);

        // Assert
        expect(result.gitExit).toBe(128);
        expect(result.outcome).toBe('WORKING_TREE_DIRTY');
        expect(Object.keys(sequencerOf(pair.peer) ?? {})).toEqual(NO_COMMIT_SEQUENCER_FILES);
        expect(sequencerOf(pair.peer)?.opts).toBe(NO_COMMIT_OPTS);
        expect(sequencerOf(pair.ours)).toEqual(sequencerOf(pair.peer));
      });
    });

    describe('When the index holds an unmerged entry and --no-commit replays one commit', () => {
      it('Then both tools refuse and leave no sequencer', async () => {
        // Arrange
        const sut = bothRun;

        // Act
        const result = await sut(verb, leaveUnmergedEntry, first, true);

        // Assert
        expect(result.gitExit).toBe(128);
        expect(result.outcome).toBe('WORKING_TREE_DIRTY');
        expect(sequencerOf(pair.peer)).toBeUndefined();
        expect(sequencerOf(pair.ours)).toBeUndefined();
      });
    });

    describe('When the index holds a staged change and --no-commit replays both commits', () => {
      it('Then both tools accept it and leave no sequencer', async () => {
        // Arrange
        const sut = bothRun;

        // Act
        const result = await sut(verb, stageChange, both, true);

        // Assert
        expect(result.gitExit).toBe(0);
        expect(result.outcome).toBeUndefined();
        expect(sequencerOf(pair.peer)).toBeUndefined();
        expect(sequencerOf(pair.ours)).toBeUndefined();
      });
    });

    describe('When the index holds a staged change and one commit is replayed', () => {
      it('Then both tools refuse and leave no sequencer', async () => {
        // Arrange
        const sut = bothRun;

        // Act
        const result = await sut(verb, stageChange, first);

        // Assert
        expect(result.gitExit).toBe(128);
        expect(result.outcome).toBe('WORKING_TREE_DIRTY');
        expect(sequencerOf(pair.peer)).toBeUndefined();
        expect(sequencerOf(pair.ours)).toBeUndefined();
      });
    });

    describe('When the index holds a staged change and a revision does not resolve', () => {
      it('Then both tools refuse and leave no sequencer', async () => {
        // Arrange
        const sut = bothRun;

        // Act
        const result = await sut(verb, stageChange, (commits) => [...commits.slice(0, 1), 'nope']);

        // Assert
        expect(result.gitExit).toBe(128);
        expect(sequencerOf(pair.peer)).toBeUndefined();
        expect(sequencerOf(pair.ours)).toBeUndefined();
      });
    });
  });
  describe.each(['cherry-pick', 'revert'] as const)(
    'Given a refused --no-commit %s sequence with its unmerged entry resolved',
    (verb) => {
      /** Everything a resumed sequence leaves for the next command to read. */
      const stateOf = (dir: string): Readonly<Record<string, string | undefined>> => {
        const read = (name: string): string | undefined => {
          const at = path.join(dir, '.git', name);
          return existsSync(at) ? readFileSync(at, 'utf8') : undefined;
        };
        return {
          head: git(dir, 'rev-parse', 'HEAD').trim(),
          status: git(dir, 'status', '--porcelain'),
          index: git(dir, 'ls-files', '-s'),
          mergeMsg: read('MERGE_MSG'),
          revertHead: read('REVERT_HEAD'),
          cherryPickHead: read('CHERRY_PICK_HEAD'),
          origHead: read('ORIG_HEAD'),
          sequencer: JSON.stringify(sequencerOf(dir) ?? null),
        };
      };

      const resume = async (
        action: 'skip' | 'continue',
        tags: ReadonlyArray<string>,
        prepare: (dir: string) => void,
      ): Promise<{ gitExit: number; outcome: string | undefined }> => {
        const commits = buildHistory(pair.peer, verb, tags);
        prepare(pair.peer);
        await cp(pair.peer, pair.ours, { recursive: true });
        const oids = commits.map((tag) => git(pair.peer, 'rev-parse', tag).trim());
        const refused = tryRunGitWithExit(['-C', pair.peer, verb, '-n', ...oids]);
        expect(refused.exitCode).toBe(128);
        const repo = await openRepository({ cwd: pair.ours });
        const namespace = repo[verb === 'revert' ? 'revert' : 'cherryPick'];
        await namespace.run({ commits: oids, noCommit: true }).catch(() => undefined);
        for (const dir of [pair.peer, pair.ours]) {
          writeWork(dir, 'u', 'Y\n');
          git(dir, 'add', 'u');
        }
        const gitRun = tryRunGitWithExit([
          '-C',
          pair.peer,
          '-c',
          'core.editor=true',
          verb,
          `--${action}`,
        ]);
        const outcome = await namespace[action]().then(
          () => undefined,
          (error: unknown) => errorDataCode(error),
        );
        await repo.dispose();
        return { gitExit: gitRun.exitCode, outcome };
      };

      const conflictOnG = (dir: string): void => leaveUnmergedEntry(dir, ['g']);

      describe.each([
        ['skip', 1, ['c1', 'c2']],
        ['skip', 2, ['c1', 'c2', 'c3']],
        ['continue', 1, ['c1', 'c2']],
        ['continue', 2, ['c1', 'c2', 'c3']],
      ] as const)(
        'When it is resumed with --%s and %i pick(s) remain',
        (action, _remaining, tags) => {
          it('Then both tools apply the remaining picks without committing and leave the same state', async () => {
            // Arrange
            const sut = resume;

            // Act
            const result = await sut(action, tags, leaveUnmergedEntry);

            // Assert
            expect(result.gitExit).toBe(0);
            expect(result.outcome).toBeUndefined();
            expect(stateOf(pair.ours)).toEqual(stateOf(pair.peer));
            expect(stateOf(pair.peer).sequencer).toBe('null');
            expect(stateOf(pair.peer).mergeMsg).toBeDefined();
          });
        },
      );

      describe.each(['skip', 'continue'] as const)(
        'When it is resumed with --%s and a remaining pick conflicts',
        (action) => {
          it('Then both tools stop on the conflict and keep the sequencer, the markers and the on-disk todo', async () => {
            // Arrange
            const sut = resume;

            // Act
            const result = await sut(action, ['c1', 'c2', 'c3'], conflictOnG);

            // Assert
            expect(result.gitExit).toBe(1);
            expect(result.outcome).toBeUndefined();
            expect(stateOf(pair.ours)).toEqual(stateOf(pair.peer));
            expect(stateOf(pair.peer).sequencer).toContain('opts');
          });
        },
      );
    },
  );
});
