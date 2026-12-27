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

const shell = (site: string, script: string) =>
  spawnSync('sh', ['-c', `${NAMES}\n${script}`], {
    cwd: path.join(site, 'repo'),
    env: DATED_ENV,
    timeout: GIT_SPAWN_TIMEOUT_MS,
  });

const exitOf = (site: string, script: string): number | null => shell(site, script).status;

/** What `script` prints, a character for each byte. */
const printed = (site: string, script: string): string => {
  const { status, stdout } = shell(site, script);
  expect(status).toBe(0);
  return stdout.toString('latin1');
};

interface Command {
  readonly command: string;
  /** Run in the repository, after a commit tracks `d/<file>` for each file of the row. */
  readonly prepare: string;
  /** The directory the command is about to remove, seen from the repository. */
  readonly directory: string;
  readonly theirs: string;
  /** Whether it refuses where it keeps something; one that does not leaves the directory in place. */
  readonly refuses: boolean;
  readonly ours: (repo: Repository, site: string) => Promise<unknown>;
}

const SPARSE: Command = {
  command: 'sparseCheckout.set',
  prepare: ':',
  directory: 'd',
  theirs: 'git sparse-checkout set --cone keep',
  refuses: false,
  ours: (repo) => repo.sparseCheckout.set({ patterns: ['keep'], cone: true }),
};

const REAPPLY: Command = {
  command: 'sparseCheckout.reapply',
  prepare:
    'git config core.sparseCheckout true && git config core.sparseCheckoutCone true' +
    " && mkdir -p .git/info && printf '/*\\n!/*/\\n/keep/\\n' > .git/info/sparse-checkout",
  directory: 'd',
  theirs: 'git sparse-checkout reapply',
  refuses: false,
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
  refuses: true,
  ours: (repo) => repo.checkout({ rev: 'other' }),
};

const MERGE: Command = {
  command: 'merge',
  prepare: `${FILE_ON_OTHER} && echo z > z && git add z && git commit -q -m ahead`,
  directory: 'd',
  theirs: 'git merge -q -m merged other',
  refuses: true,
  ours: (repo) => repo.merge.run({ rev: 'other', message: 'merged' }),
};

const WORKTREE: Command = {
  command: 'worktree.remove',
  prepare: 'git worktree add -q --detach ../w',
  directory: '../w/d',
  theirs: 'git worktree remove ../w',
  refuses: true,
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
  refuses: true,
  ours: (repo) => repo.submodule.deinit({ paths: ['sub'] }),
};

const RM: Command = {
  command: 'rm of a submodule',
  prepare: AS_SUBMODULE,
  directory: 'sub/d',
  theirs: 'git rm -q sub',
  refuses: true,
  ours: (repo) => repo.rm(['sub']),
};

const COMMANDS = [SPARSE, REAPPLY, CHECKOUT, MERGE, WORKTREE, DEINIT, RM];

interface Content {
  /** Run in `d` before the base commit, then in the directory about to be removed. */
  readonly tracked: string;
  readonly added: string;
  /** The file at stake, seen from that directory. */
  readonly file: string;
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

const holdsFile = (site: string, { directory }: Command, { file }: Content): boolean =>
  exitOf(site, `test -e "${directory}/${file}"`) === 0;

/** Every name beside and in the work trees by its bytes, the index and the status, as git reads them. */
const stateOf = (site: string) => ({
  disk: printed(site, `cd .. && find . -name .git -prune -o -print | LC_ALL=C sort`),
  index: printed(site, 'git ls-files -s -t'),
  status: printed(site, 'git status --porcelain'),
});

interface Outcome {
  readonly refused: boolean;
  readonly kept: boolean;
  readonly state: ReturnType<typeof stateOf>;
}

const outcomeOf = (
  site: string,
  command: Command,
  content: Content,
  refused: boolean,
): Outcome => ({
  refused,
  kept: holdsFile(site, command, content),
  state: stateOf(site),
});

const gitOutcome = (site: string, command: Command, content: Content): Outcome =>
  outcomeOf(site, command, content, exitOf(site, command.theirs) !== 0);

const hasRefused = async (site: string, command: Command): Promise<boolean> => {
  const repo = await openRepository({ cwd: path.join(site, 'repo') });
  try {
    await command.ours(repo, site);
    return false;
  } catch (error) {
    if (!(error instanceof TsgitError)) throw error;
    return true;
  } finally {
    await repo.dispose();
  }
};

const tsgitOutcome = async (site: string, command: Command, content: Content): Promise<Outcome> =>
  outcomeOf(site, command, content, await hasRefused(site, command));

const KEPT_BY_BOTH = [
  {
    given: 'an untracked raw file beside its tracked U+FFFD twin',
    tracked: 'echo t > "$twin"',
    added: 'echo p > "$raw"',
    file: '$raw',
  },
  {
    given: 'an untracked raw file whose U+FFFD spelling is ignored',
    tracked: 'echo "$twin" > .gitignore',
    added: 'echo p > "$raw"',
    file: '$raw',
  },
  {
    given: 'a tracked raw file that was edited',
    tracked: 'echo t > "$raw"',
    added: 'echo longer > "$raw"',
    file: '$raw',
  },
  {
    given: 'an edited tracked raw file in a directory that goes and is itself ignored',
    tracked: 'echo /d/ > ../.gitignore && echo t > "$raw"',
    added: 'echo longer > "$raw"',
    file: '$raw',
  },
  {
    given: 'an edited tracked raw file below a directory that goes and is itself ignored',
    tracked: 'echo /d/ > ../.gitignore && mkdir n && echo t > "n/$raw"',
    added: 'echo longer > "n/$raw"',
    file: 'n/$raw',
  },
  {
    given: 'an edited tracked raw file in an ignored directory below the one that goes',
    tracked: 'echo n/ > .gitignore && mkdir n && echo t > "n/$raw"',
    added: 'echo longer > "n/$raw"',
    file: 'n/$raw',
  },
  {
    given: 'an untracked file with the U+FFFD spelling of a tracked raw one',
    tracked: 'echo t > "$raw"',
    added: 'rm "$raw" && echo p > "$twin"',
    file: '$twin',
  },
  {
    given: 'an untracked file with the U+FFFD spelling of a raw ignore pattern',
    tracked: 'echo "$raw" > .gitignore',
    added: 'echo p > "$twin"',
    file: '$twin',
  },
  {
    given: 'a file in a directory with the U+FFFD spelling of a raw ignore pattern',
    tracked: 'echo "$raw/" > .gitignore',
    added: 'mkdir "$twin" && echo p > "$twin/x"',
    file: '$twin/x',
  },
];

const REMOVED_BY_BOTH = [
  {
    given: 'a raw file in an ignored directory below the one that goes',
    tracked: 'echo node_modules/ > .gitignore',
    added: 'mkdir node_modules && echo p > "node_modules/$raw"',
    file: 'node_modules/$raw',
  },
  {
    given: 'a raw file in a directory that goes and is itself ignored',
    tracked: 'echo /d/ > ../.gitignore',
    added: 'echo p > "$raw"',
    file: '$raw',
  },
];

/** Work-tree entry names that are not UTF-8 are not modelled, so tsgit cannot tell these are safe to lose. */
const KEPT_BY_TSGIT = [
  { given: 'a tracked raw file, unchanged', tracked: 'echo t > "$raw"', added: ':', file: '$raw' },
  {
    given: 'a raw file its own bytes ignore',
    tracked: 'echo "$raw" > .gitignore',
    added: 'echo p > "$raw"',
    file: '$raw',
  },
  {
    given: 'a tracked raw file, unchanged, in an ignored directory',
    tracked: 'echo n/ > .gitignore && mkdir n && echo t > "n/$raw"',
    added: ':',
    file: 'n/$raw',
  },
  { given: 'an empty raw directory', tracked: ':', added: 'mkdir "$raw"', file: '$raw' },
];

const RM_REFUSED = [
  {
    given: 'staged content that is neither on disk nor in HEAD',
    change: 'echo staged > "$raw" && git add "$raw" && echo later > "$raw"',
  },
  { given: 'staged content', change: 'echo staged > "$raw" && git add "$raw"' },
  { given: 'an edit', change: 'echo edited > "$raw"' },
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
            const result = await sut(ours, command, content);

            // Assert
            expect(result).toStrictEqual(gitOutcome(theirs, command, content));
            expect(result).toMatchObject({ refused: command.refuses, kept: true });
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
            const result = await sut(ours, command, content);

            // Assert
            expect(result).toStrictEqual(gitOutcome(theirs, command, content));
            expect(result).toMatchObject({ refused: false, kept: false });
          },
          ROW_TIMEOUT,
        );
      });
    });

    describe.each(RM_REFUSED)('Given a tracked raw file with $given', ({ change }) => {
      describe('When the tree is removed by rm, unforced', () => {
        it(
          'Then git and tsgit both refuse and keep the index',
          async () => {
            // Arrange
            const site = seedSite();
            const script = `echo t > "$raw" && git add . && git commit -q -m t && ${change}`;
            expect(exitOf(site, script)).toBe(0);
            const before = printed(site, 'git ls-files -s');
            const removeAll = {
              ...RM,
              ours: (repo: Repository) => repo.rm(['.'], { recursive: true }),
            };
            const sut = hasRefused;

            // Act
            const result = await sut(site, removeAll);

            // Assert
            expect(result).toBe(true);
            expect(exitOf(site, 'git rm -q -r .')).toBe(1);
            expect(printed(site, 'git ls-files -s')).toBe(before);
          },
          ROW_TIMEOUT,
        );
      });
    });

    describe('Given staged raw content where a directory stands', () => {
      describe('When the tree is removed by rm, unforced', () => {
        it(
          'Then git and tsgit both empty the index and keep the directory',
          async () => {
            // Arrange
            const script = 'echo s > "$raw" && git add "$raw" && rm "$raw" && mkdir "$raw"';
            const [theirs, ours] = [seedSite(), seedSite()];
            for (const site of [theirs, ours]) {
              expect(exitOf(site, `${script} && echo u > "$raw/u"`)).toBe(0);
            }
            const removeAll = {
              ...RM,
              ours: (repo: Repository) => repo.rm(['.'], { recursive: true }),
            };
            const sut = hasRefused;

            // Act
            const result = await sut(ours, removeAll);

            // Assert
            expect(result).toBe(false);
            expect(exitOf(theirs, 'git rm -q -r .')).toBe(0);
            for (const site of [theirs, ours]) {
              expect(printed(site, 'git ls-files -s; cat "$raw/u"')).toBe('u\n');
            }
          },
          ROW_TIMEOUT,
        );
      });
    });

    describe('Given a sparse pattern that leaves out a raw file, and a tracked file with its U+FFFD spelling', () => {
      describe('When the patterns are reapplied', () => {
        it(
          'Then git and tsgit both keep that file, and tsgit alone keeps the raw one',
          async () => {
            // Arrange
            const script =
              'echo r > "$raw" && echo p > "$twin" && git add . && git commit -q -m t' +
              ' && git config core.sparseCheckout true && git config core.sparseCheckoutCone false' +
              ' && mkdir -p .git/info && printf \'/*\\n!%s\\n\' "$raw" > .git/info/sparse-checkout';
            const [theirs, ours] = [seedSite(), seedSite()];
            for (const site of [theirs, ours]) expect(exitOf(site, script)).toBe(0);
            const sut = hasRefused;

            // Act
            const result = await sut(ours, REAPPLY);

            // Assert
            expect(result).toBe(false);
            expect(exitOf(theirs, REAPPLY.theirs)).toBe(0);
            const state = 'cat "$twin" && git ls-files -t "$twin"';
            expect(printed(ours, state)).toBe('p\nH "f\\357\\277\\275"\n');
            expect(printed(theirs, state)).toBe(printed(ours, state));
            expect(exitOf(ours, 'test -f "$raw"')).toBe(0);
            expect(exitOf(theirs, 'test -f "$raw"')).toBe(1);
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
            const result = await sut(ours, command, content);

            // Assert
            expect(gitOutcome(theirs, command, content)).toMatchObject({
              refused: false,
              kept: false,
            });
            expect(result).toMatchObject({ refused: command.refuses, kept: true });
          },
          ROW_TIMEOUT,
        );
      });
    });
  },
);
