/**
 * Cross-tool interop — `stash push` over names that are not UTF-8, which a stash of tsgit cannot hold,
 * and `stash pop` of a stash git made, which can.
 *
 * @proves
 *   surface:        stash
 *   bucket:         cross-tool-interop
 *   unique:         a push that cannot save a raw file, or a pop that cannot restore one, refuses and leaves the repository as it was, on Linux
 *   interopSurface: stash
 */
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { TsgitError } from '../../src/domain/error.js';
import { openRepository } from '../../src/index.node.js';
import { GIT_AVAILABLE, GIT_SPAWN_TIMEOUT_MS } from './interop-helpers.js';
import { root, seedSite } from './raw-worktree-path-fixtures.js';
import { DATED_ENV } from './rebase-patch-fixtures.js';

const ROW_TIMEOUT = 60_000;

const NAMES = `raw="$(printf 'f\\351')"; twin="$(printf 'f\\357\\277\\275')"`;

const shell = (site: string, script: string): string => {
  const { status, stdout } = spawnSync('sh', ['-c', `${NAMES}\n${script}`], {
    cwd: path.join(site, 'repo'),
    env: DATED_ENV,
    timeout: GIT_SPAWN_TIMEOUT_MS,
  });
  expect(status).toBe(0);
  return stdout.toString('latin1');
};

/** The files of the work tree with their content, the index and the stash, by their bytes. */
const stateOf = (site: string): string =>
  shell(
    site,
    'find . -name .git -prune -o -type f -print -exec cat {} + | LC_ALL=C sort' +
      ' && git ls-files -s && git for-each-ref refs/stash',
  );

const codeOf = async (run: () => Promise<unknown>): Promise<string | undefined> => {
  try {
    await run();
    return undefined;
  } catch (error) {
    return (error as TsgitError).data.code;
  }
};

const push = async (site: string, includeUntracked: boolean): Promise<string | undefined> => {
  const repo = await openRepository({ cwd: path.join(site, 'repo') });
  try {
    return await codeOf(() => repo.stash.push({ includeUntracked }));
  } finally {
    await repo.dispose();
  }
};

const REFUSED = [
  {
    given: 'an untracked raw file with no twin',
    seed: 'mkdir d && echo p > "d/$raw"',
    includeUntracked: true,
    saved: 'git show "stash^3:d/$raw"',
    content: 'p\n',
  },
  {
    given: 'an untracked raw file beside a tracked U+FFFD twin',
    seed: 'mkdir d && echo t > "d/$twin" && git add . && git commit -q -m t && echo p > "d/$raw"',
    includeUntracked: true,
    saved: 'git show "stash^3:d/$raw"',
    content: 'p\n',
  },
  {
    given: 'an edited raw file below a directory that HEAD holds as a file',
    seed: 'git rm -q c && mkdir c && echo t > "c/$raw" && git add . && echo edited > "c/$raw"',
    includeUntracked: false,
    saved: 'git show "stash:c/$raw"',
    content: 'edited\n',
  },
];

const pop = async (site: string, restoreIndex: boolean): Promise<string | undefined> => {
  const repo = await openRepository({ cwd: path.join(site, 'repo') });
  try {
    return await codeOf(() => repo.stash.pop({ restoreIndex }));
  } finally {
    await repo.dispose();
  }
};

const POP_REFUSED = [
  { given: 'an untracked raw file', seed: 'mkdir d && echo p > "d/$raw"' },
  { given: 'an untracked file in a raw directory', seed: 'mkdir "$raw" && echo p > "$raw/x"' },
  { given: 'a staged new raw file', seed: 'echo p > "$raw" && git add "$raw"' },
  {
    given: 'an edit of a tracked raw file',
    seed: 'echo t > "$raw" && git add . && git commit -q -m t && echo edited > "$raw"',
  },
];

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!GIT_AVAILABLE || process.platform !== 'linux')(
  'raw names in a stash, interop',
  () => {
    describe.each(REFUSED)('Given $given', ({ seed, includeUntracked, saved, content }) => {
      describe('When stash push runs', () => {
        it(
          'Then git saves it, and tsgit refuses with nothing changed',
          async () => {
            // Arrange
            const [theirs, ours] = [seedSite(), seedSite()];
            for (const site of [theirs, ours]) shell(site, seed);
            const before = stateOf(ours);
            const sut = push;

            // Act
            const result = await sut(ours, includeUntracked);

            // Assert
            expect(
              shell(theirs, `git stash push -q ${includeUntracked ? '-u' : ''} && ${saved}`),
            ).toBe(content);
            expect(result).toBe('UNSUPPORTED_OPERATION');
            expect(stateOf(ours)).toBe(before);
          },
          ROW_TIMEOUT,
        );
      });
    });

    describe.each(POP_REFUSED)('Given a stash git made of $given', ({ seed }) => {
      describe.each([false, true])('When it is popped, restoring the index: %s', (restoreIndex) => {
        it(
          'Then tsgit refuses with nothing changed, and git still restores it',
          async () => {
            // Arrange
            const site = seedSite();
            shell(site, `${seed} && echo edited > c`);
            const stashed = stateOf(site);
            shell(site, 'git stash push -q -u');
            const before = stateOf(site);
            const sut = pop;

            // Act
            const result = await sut(site, restoreIndex);

            // Assert
            expect(result).toBe('UNSUPPORTED_OPERATION');
            expect(stateOf(site)).toBe(before);
            shell(site, 'git stash pop -q --index');
            expect(stateOf(site)).toBe(stashed);
          },
          ROW_TIMEOUT,
        );
      });
    });

    describe('Given a stash git made of a plain edit beside an unchanged tracked raw file', () => {
      describe('When it is popped', () => {
        it(
          'Then the edit is back as git brings it back',
          async () => {
            // Arrange
            const [theirs, ours] = [seedSite(), seedSite()];
            for (const site of [theirs, ours]) {
              shell(site, 'echo t > "$raw" && git add . && git commit -q -m t && echo edited > c');
              shell(site, 'git stash push -q');
            }
            const sut = pop;

            // Act
            const result = await sut(ours, false);

            // Assert
            shell(theirs, 'git stash pop -q');
            expect(result).toBeUndefined();
            expect(stateOf(ours)).toBe(stateOf(theirs));
          },
          ROW_TIMEOUT,
        );
      });
    });

    describe('Given an untracked file with the U+FFFD spelling of a tracked raw one', () => {
      describe('When stash push saves the untracked files', () => {
        it(
          'Then the stash holds it, as with git',
          async () => {
            // Arrange
            const [theirs, ours] = [seedSite(), seedSite()];
            for (const site of [theirs, ours]) {
              shell(site, 'mkdir d && echo t > "d/$raw" && git add . && git commit -q -m t');
              shell(site, 'echo p > "d/$twin"');
            }
            const sut = push;

            // Act
            const result = await sut(ours, true);

            // Assert
            shell(theirs, 'git stash push -q -u');
            const untracked = 'git ls-tree -r -z "stash^3" && find d -type f | LC_ALL=C sort';
            expect(result).toBeUndefined();
            expect(shell(ours, untracked)).toBe(shell(theirs, untracked));
          },
          ROW_TIMEOUT,
        );
      });
    });
  },
);
