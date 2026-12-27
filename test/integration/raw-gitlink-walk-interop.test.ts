/**
 * Cross-tool interop — the walks of a work tree beside a submodule whose path holds a byte that is
 * not UTF-8.
 *
 * @proves
 *   surface:        status, add, worktree.remove
 *   bucket:         cross-tool-interop
 *   unique:         a checked-out submodule at a raw path is never walked into, on Linux
 *   interopSurface: status
 */
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { openRepository } from '../../src/index.node.js';
import { GIT_AVAILABLE, GIT_SPAWN_TIMEOUT_MS } from './interop-helpers.js';
import { gitExitOf, root, seedSite } from './raw-worktree-path-fixtures.js';
import { DATED_ENV } from './rebase-patch-fixtures.js';

const ROW_TIMEOUT = 60_000;

/** `$raw` is a submodule path that is not UTF-8, `$twin` the one that has its U+FFFD spelling. */
const NAMES = `set -e; raw="$(printf 's\\351')"; twin="$(printf 's\\357\\277\\275')"`;

/** A repository that tracks and holds a submodule at `$raw`, after `more` ran in it. */
const seed = (more: string): string => {
  const site = seedSite();
  const script = [
    NAMES,
    'git clone -q . "$raw"',
    'git -c advice.addEmbeddedRepo=false add "$raw"',
    'git commit -q -m sub',
    more,
  ].join('\n');
  expect(gitExitOf(site, script)).toBe(0);
  return site;
};

const printed = (site: string, script: string): string => {
  const { status, stdout } = spawnSync('sh', ['-c', script], {
    cwd: path.join(site, 'repo'),
    env: DATED_ENV,
    timeout: GIT_SPAWN_TIMEOUT_MS,
  });
  expect(status).toBe(0);
  return stdout.toString('latin1');
};

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!GIT_AVAILABLE || process.platform !== 'linux')(
  'raw submodule path beside a walk, interop',
  () => {
    describe('Given a checked-out submodule at a raw path and an untracked file', () => {
      describe('When status runs', () => {
        it(
          'Then it lists the untracked file git lists',
          async () => {
            // Arrange
            const site = seed('echo n > new');
            const sut = await openRepository({ cwd: path.join(site, 'repo') });

            // Act
            const result = await sut.status();

            // Assert
            await sut.dispose();
            expect(printed(site, 'git status --porcelain')).toBe('?? new\n');
            expect(result.untracked).toEqual(['new']);
          },
          ROW_TIMEOUT,
        );
      });

      describe('When the whole tree is added', () => {
        it(
          'Then the untracked file is staged as git stages it',
          async () => {
            // Arrange
            const ours = seed('echo n > new');
            const theirs = seed('echo n > new && git add .');
            const sut = await openRepository({ cwd: path.join(ours, 'repo') });

            // Act
            await sut.add(['.']);

            // Assert
            await sut.dispose();
            const result = printed(ours, 'git ls-files -s');
            expect(result).toBe(printed(theirs, 'git ls-files -s'));
            expect(result).toContain('\tnew\n');
          },
          ROW_TIMEOUT,
        );
      });
    });

    describe('Given a tracked raw file that an ignore pattern covers', () => {
      describe('When the whole tree is added', () => {
        it(
          'Then the index keeps it as git keeps it',
          async () => {
            // Arrange
            const more =
              'echo t > "f$raw" && echo "f$raw" > .gitignore && git add -f . && echo n > new';
            const ours = seed(more);
            const theirs = seed(`${more} && git add .`);
            const sut = await openRepository({ cwd: path.join(ours, 'repo') });

            // Act
            await sut.add(['.']);

            // Assert
            await sut.dispose();
            const result = printed(ours, 'git ls-files -s');
            expect(result).toBe(printed(theirs, 'git ls-files -s'));
            expect(result).toContain('"fs\\351"');
          },
          ROW_TIMEOUT,
        );
      });
    });

    describe('Given a real U+FFFD directory with an untracked file, beside a tracked raw submodule', () => {
      describe('When worktree.remove runs, unforced', () => {
        it(
          'Then git and tsgit both refuse and keep the file',
          async () => {
            // Arrange
            const site = seed(
              'git worktree add -q --detach ../w && mkdir "../w/$twin" && echo p > "../w/$twin/p"',
            );
            const sut = await openRepository({ cwd: path.join(site, 'repo') });

            // Act
            let caught: unknown;
            try {
              await sut.worktree.remove(path.join(site, 'w'));
            } catch (error) {
              caught = error;
            }

            // Assert
            await sut.dispose();
            expect(caught).toMatchObject({ data: { code: 'WORKTREE_DIRTY' } });
            expect(gitExitOf(site, 'git worktree remove ../w')).not.toBe(0);
            expect(printed(site, `${NAMES}; cat "../w/$twin/p"`)).toBe('p\n');
          },
          ROW_TIMEOUT,
        );
      });
    });
  },
);
