/**
 * Cross-tool interop — which commands read `submodule.<name>.ignore` when git cannot parse it: a
 * merge reads the value of every gitlink, a pick or a revert only that of one staged apart from HEAD.
 *
 * @proves
 *   surface:        merge
 *   bucket:         cross-tool-interop
 *   unique:         an unreadable submodule ignore value refuses exactly the commands git refuses
 */
import { appendFileSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, describe, expect, it, onTestFinished } from 'vitest';
import type { TsgitError } from '../../src/domain/error.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { GIT_AVAILABLE, tryRunGitWithExit } from './interop-helpers.js';
import {
  buildTwins,
  commitAll,
  DATED_ENV,
  disposeStops,
  GIT_FATAL,
  git,
  gitlink,
  write,
} from './rebase-patch-fixtures.js';

const ROW_TIMEOUT = 60_000;
const LINK_ID = '1'.repeat(40);

/** HEAD holds the gitlink `s` and `t`; `other` edits `t` and `last` edits `u`, so each command has work. */
const history = (dir: string): void => {
  write(dir, 't', '1\n');
  write(dir, '.gitmodules', '[submodule "ns"]\n\tpath = s\n\turl = ./x\n');
  gitlink(dir, 's', LINK_ID);
  commitAll(dir, 'link');
  git(dir, 'checkout', '-q', '-b', 'other');
  write(dir, 't', '2\n');
  commitAll(dir, 'other');
  git(dir, 'checkout', '-q', '-b', 'mine', 'other~1');
  write(dir, 'u', '1\n');
  commitAll(dir, 'last');
  appendFileSync(path.join(dir, '.git', 'config'), '[submodule "ns"]\n\tignore = bogus\n');
};

const unmergedLink = (dir: string): void => {
  git(dir, 'update-index', '--force-remove', 's');
  tryRunGitWithExit(['-C', dir, 'update-index', '--index-info'], {
    env: DATED_ENV,
    input: [1, 2, 3].map((stage) => `160000 ${String(stage).repeat(40)} ${stage}\ts\n`).join(''),
  });
};

interface CommandRow {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly ours: (repo: Repository) => Promise<unknown>;
  readonly exitCode: number;
  readonly refusal: string | undefined;
}

const PICK = {
  command: 'cherry-pick',
  args: ['cherry-pick', 'other'],
  ours: (repo: Repository) => repo.cherryPick.run({ commits: ['other'] }),
};
const REVERT = {
  command: 'revert',
  args: ['revert', '--no-edit', 'HEAD'],
  ours: (repo: Repository) => repo.revert.run({ commits: ['HEAD'] }),
};
const MERGE = {
  command: 'merge',
  args: ['merge', '--no-edit', 'other'],
  ours: (repo: Repository) => repo.merge.run({ rev: 'other' }),
};

const UNMOVED: ReadonlyArray<CommandRow> = [
  { ...PICK, exitCode: 0, refusal: undefined },
  { ...REVERT, exitCode: 0, refusal: undefined },
  { ...MERGE, exitCode: GIT_FATAL, refusal: 'CONFIG_INVALID_ENUM_VALUE' },
];

const UNMERGED: ReadonlyArray<CommandRow> = [
  { ...PICK, exitCode: GIT_FATAL, refusal: 'WORKING_TREE_DIRTY' },
  { ...REVERT, exitCode: GIT_FATAL, refusal: 'WORKING_TREE_DIRTY' },
];

/** The tree of every commit HEAD reaches: a refused command adds none. */
const treesOf = (dir: string): string => git(dir, 'log', '--format=%T');

const refusalOf = async (run: () => Promise<unknown>): Promise<string | undefined> => {
  try {
    await run();
    return undefined;
  } catch (error) {
    return (error as TsgitError).data.code;
  }
};

describe.skipIf(!GIT_AVAILABLE)('an unreadable submodule ignore value', () => {
  afterAll(disposeStops);

  describe.each([
    { state: 'an unmoved gitlink', arrange: () => {}, rows: UNMOVED },
    { state: 'an unmerged gitlink', arrange: unmergedLink, rows: UNMERGED },
  ])('Given $state', ({ arrange, rows }) => {
    describe.each(rows)('When both tools run $command', ({ args, ours, exitCode, refusal }) => {
      it(
        'Then both take or refuse it alike',
        async () => {
          // Arrange
          const twins = buildTwins((dir) => {
            history(dir);
            arrange(dir);
          });
          const repo = await openRepository({ cwd: twins.ours });
          onTestFinished(() => repo.dispose());
          const sut = ours;

          // Act
          const theirs = tryRunGitWithExit(['-C', twins.theirs, ...args], { env: DATED_ENV });
          const result = await refusalOf(() => sut(repo));

          // Assert
          expect([theirs.exitCode, result]).toEqual([exitCode, refusal]);
          expect(treesOf(twins.ours)).toBe(treesOf(twins.theirs));
        },
        ROW_TIMEOUT,
      );
    });
  });
});
