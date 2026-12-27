/**
 * Cross-tool interop — a command that removes a directory, unforced, where a name in it holds a byte
 * that is not UTF-8.
 *
 * @proves
 *   surface:        worktree
 *   bucket:         cross-tool-interop
 *   unique:         an unforced removal never takes a raw file git keeps, on Linux
 *   interopSurface: worktree
 */
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { TsgitError } from '../../src/domain/error.js';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { GIT_AVAILABLE, GIT_SPAWN_TIMEOUT_MS } from './interop-helpers.js';
import { root, seedSite } from './raw-worktree-path-fixtures.js';
import { DATED_ENV } from './rebase-patch-fixtures.js';

const ROW_TIMEOUT = 60_000;

/** `$raw` is a name that is not UTF-8, `$twin` the one that has its U+FFFD spelling. */
const NAMES = `raw="$(printf 'f\\351')"; twin="$(printf 'f\\357\\277\\275')"`;

const exitOf = (site: string, script: string): number | null =>
  spawnSync('sh', ['-c', `${NAMES}\n${script}`], {
    cwd: path.join(site, 'repo'),
    env: DATED_ENV,
    timeout: GIT_SPAWN_TIMEOUT_MS,
  }).status;

interface Command {
  readonly command: string;
  /** Run in the repository, after a commit tracks `d/<file>` for each file of the row. */
  readonly prepare: string;
  /** The directory the command is about to remove, seen from the repository. */
  readonly directory: string;
  readonly theirs: string;
  readonly ours: (repo: Repository, site: string) => Promise<unknown>;
}

const SPARSE: Command = {
  command: 'sparseCheckout.set',
  prepare: ':',
  directory: 'd',
  theirs: 'git sparse-checkout set --cone keep',
  ours: (repo) => repo.sparseCheckout.set({ patterns: ['keep'], cone: true }),
};

const REAPPLY: Command = {
  command: 'sparseCheckout.reapply',
  prepare:
    'git config core.sparseCheckout true && git config core.sparseCheckoutCone true' +
    " && mkdir -p .git/info && printf '/*\\n!/*/\\n/keep/\\n' > .git/info/sparse-checkout",
  directory: 'd',
  theirs: 'git sparse-checkout reapply',
  ours: (repo) => repo.sparseCheckout.reapply(),
};

const FILE_ON_OTHER =
  'git checkout -q -b other && git rm -r -q d && echo file > d && git add d' +
  ' && git commit -q -m other && git checkout -q main';

const CHECKOUT: Command = {
  command: 'checkout',
  prepare: FILE_ON_OTHER,
  directory: 'd',
  theirs: 'git checkout -q other',
  ours: (repo) => repo.checkout({ rev: 'other' }),
};

const MERGE: Command = {
  command: 'merge',
  prepare: `${FILE_ON_OTHER} && echo z > z && git add z && git commit -q -m ahead`,
  directory: 'd',
  theirs: 'git merge -q -m merged other',
  ours: (repo) => repo.merge.run({ rev: 'other', message: 'merged' }),
};

const WORKTREE: Command = {
  command: 'worktree.remove',
  prepare: 'git worktree add -q --detach ../w',
  directory: '../w/d',
  theirs: 'git worktree remove ../w',
  ours: (repo, site) => repo.worktree.remove(path.join(site, 'w')),
};

const AS_SUBMODULE =
  'git clone -q --bare . ../up && git rm -r -q d && git commit -q -m none' +
  ' && git -c protocol.file.allow=always submodule --quiet add ../up sub && git commit -q -m sub';

const DEINIT: Command = {
  command: 'submodule.deinit',
  prepare: AS_SUBMODULE,
  directory: 'sub/d',
  theirs: 'git submodule --quiet deinit sub',
  ours: (repo) => repo.submodule.deinit({ paths: ['sub'] }),
};

const RM: Command = {
  command: 'rm of a submodule',
  prepare: AS_SUBMODULE,
  directory: 'sub/d',
  theirs: 'git rm -q sub',
  ours: (repo) => repo.rm(['sub']),
};

const COMMANDS = [SPARSE, REAPPLY, CHECKOUT, MERGE, WORKTREE, DEINIT, RM];

interface Content {
  /** Run in `d` before the base commit, then in the directory about to be removed. */
  readonly tracked: string;
  readonly added: string;
}

const seed = ({ prepare, directory }: Command, { tracked, added }: Content): string => {
  const site = seedSite();
  const script = [
    'set -e',
    'mkdir d keep && echo k > keep/a && echo b > d/b',
    `(cd d && ${tracked})`,
    'git add -A -f . && git commit -q -m tracked',
    prepare,
    `cd "${directory}" && ${added}`,
  ].join('\n');
  expect(exitOf(site, script)).toBe(0);
  return site;
};

const holdsRaw = (site: string, { directory }: Command): boolean =>
  exitOf(site, `test -e "${directory}/$raw" -o -e "${directory}/node_modules/$raw"`) === 0;

/** Whether git ran, and whether the raw name is still there. */
const gitOutcome = (site: string, command: Command) => {
  const refused = exitOf(site, command.theirs) !== 0;
  return { refused, kept: holdsRaw(site, command) };
};

const tsgitOutcome = async (site: string, command: Command) => {
  const repo = await openRepository({ cwd: path.join(site, 'repo') });
  try {
    await command.ours(repo, site);
    return { refused: false, kept: holdsRaw(site, command) };
  } catch (error) {
    if (!(error instanceof TsgitError)) throw error;
    return { refused: true, kept: holdsRaw(site, command) };
  } finally {
    await repo.dispose();
  }
};

const KEPT_BY_BOTH = [
  {
    given: 'an untracked raw file beside its tracked U+FFFD twin',
    tracked: 'echo t > "$twin"',
    added: 'echo p > "$raw"',
  },
  {
    given: 'an untracked raw file whose U+FFFD spelling is ignored',
    tracked: 'echo "$twin" > .gitignore',
    added: 'echo p > "$raw"',
  },
  {
    given: 'a tracked raw file that was edited',
    tracked: 'echo t > "$raw"',
    added: 'echo longer > "$raw"',
  },
];

const REMOVED_BY_BOTH = [
  {
    given: 'a raw file in an ignored directory below the one that goes',
    tracked: 'echo node_modules/ > .gitignore',
    added: 'mkdir node_modules && echo p > "node_modules/$raw"',
  },
  {
    given: 'a raw file in a directory that goes and is itself ignored',
    tracked: 'echo /d/ > ../.gitignore',
    added: 'echo p > "$raw"',
  },
];

/** Work-tree entry names that are not UTF-8 are not modelled, so tsgit cannot tell these are safe to lose. */
const KEPT_BY_TSGIT = [
  { given: 'a tracked raw file, unchanged', tracked: 'echo t > "$raw"', added: ':' },
  {
    given: 'a raw file its own bytes ignore',
    tracked: 'echo "$raw" > .gitignore',
    added: 'echo p > "$raw"',
  },
  { given: 'an empty raw directory', tracked: ':', added: 'mkdir "$raw"' },
];

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!GIT_AVAILABLE || process.platform !== 'linux')(
  'raw names before an unforced removal, interop',
  () => {
    describe.each(KEPT_BY_BOTH)('Given $given', (content) => {
      describe.each(COMMANDS)('When $command runs, unforced', (command) => {
        it(
          'Then git and tsgit both keep it, and refuse alike',
          async () => {
            // Arrange
            const theirs = seed(command, content);
            const ours = seed(command, content);
            const sut = tsgitOutcome;

            // Act
            const result = await sut(ours, command);

            // Assert
            expect(result).toStrictEqual(gitOutcome(theirs, command));
            expect(result.kept).toBe(true);
          },
          ROW_TIMEOUT,
        );
      });
    });

    describe.each(REMOVED_BY_BOTH)('Given $given', (content) => {
      describe.each(COMMANDS)('When $command runs, unforced', (command) => {
        it(
          'Then git and tsgit both remove it',
          async () => {
            // Arrange
            const theirs = seed(command, content);
            const ours = seed(command, content);
            const sut = tsgitOutcome;

            // Act
            const result = await sut(ours, command);

            // Assert
            expect(gitOutcome(theirs, command)).toStrictEqual({ refused: false, kept: false });
            expect(result).toStrictEqual({ refused: false, kept: false });
          },
          ROW_TIMEOUT,
        );
      });
    });

    describe.each(KEPT_BY_TSGIT)('Given $given', (content) => {
      describe.each(COMMANDS)('When $command runs, unforced', (command) => {
        it(
          'Then git removes it and tsgit keeps it',
          async () => {
            // Arrange
            const theirs = seed(command, content);
            const ours = seed(command, content);
            const sut = tsgitOutcome;

            // Act
            const result = await sut(ours, command);

            // Assert
            expect(gitOutcome(theirs, command)).toStrictEqual({ refused: false, kept: false });
            expect(result.kept).toBe(true);
          },
          ROW_TIMEOUT,
        );
      });
    });
  },
);
