/**
 * Cross-tool interop — ignore rules that hold a byte that is not UTF-8.
 *
 * @proves
 *   surface:        isIgnored
 *   bucket:         cross-tool-interop
 *   unique:         a raw ignore pattern matches the bytes git matches, whatever file holds it, on Linux
 *   interopSurface: gitignore
 */
import { spawnSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { GIT_AVAILABLE, GIT_SPAWN_TIMEOUT_MS } from './interop-helpers.js';
import { gitExitOf, root, seedSite } from './raw-worktree-path-fixtures.js';
import { DATED_ENV } from './rebase-patch-fixtures.js';

const ROW_TIMEOUT = 60_000;

const SOURCES = [
  { source: '.gitignore', write: (line: string) => `printf '${line}\\n' > .gitignore` },
  {
    source: 'info/exclude',
    write: (line: string) => `mkdir -p .git/info && printf '${line}\\n' > .git/info/exclude`,
  },
  {
    source: 'core.excludesFile',
    write: (line: string) =>
      `printf '${line}\\n' > .git/global && git config core.excludesFile "$(pwd)/.git/global"`,
  },
  {
    source: 'the index',
    write: (line: string) =>
      `printf '${line}\\n' > .gitignore && git add -f .gitignore` +
      ' && git update-index --skip-worktree .gitignore && rm .gitignore',
  },
];

const PATTERNS = [
  { pattern: 'f\\351' },
  { pattern: 'f\\351*' },
  { pattern: 'f?' },
  { pattern: 'f[\\351]' },
  { pattern: '*\\351' },
  { pattern: 'F\\351' },
  { pattern: '*\\251' },
  { pattern: 'f\\303*' },
  { pattern: '\\357\\273\\277f\\351' },
  { pattern: '*\\n!f\\351' },
];

/** Paths a query names, by their octal bytes for the shell and as tsgit spells them. */
const QUERIES = [
  { bytes: 'f\\351', spelled: 'f\uDCE9' },
  { bytes: 'f\\357\\277\\275', spelled: 'f\uFFFD' },
  { bytes: 'f\\303\\251', spelled: 'f\u00E9' },
  { bytes: 'f\\351b', spelled: 'f\uDCE9b' },
];

const gitVerdicts = (site: string): ReadonlyArray<boolean> =>
  QUERIES.map(({ bytes }) => gitExitOf(site, `git check-ignore -q "$(printf '${bytes}')"`) === 0);

const tsgitVerdicts = async (site: string): Promise<ReadonlyArray<boolean>> => {
  const repo = await openRepository({ cwd: path.join(site, 'repo') });
  try {
    const paths = QUERIES.map(({ spelled }) => ({ path: spelled as never }));
    return (await repo.primitives.isIgnored(paths)).map(({ ignored }) => ignored);
  } finally {
    await repo.dispose();
  }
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
  'raw ignore patterns, interop',
  () => {
    describe.each(SOURCES)('Given rules in $source', ({ write }) => {
      describe.each(PATTERNS)('When paths are judged by $pattern', ({ pattern }) => {
        it.each(['false', 'true'])(
          'Then git and tsgit agree, core.ignorecase %s',
          async (ignoreCase) => {
            // Arrange
            const site = seedSite();
            const seed = `git config core.ignorecase ${ignoreCase} && ${write(pattern)}`;
            expect(gitExitOf(site, seed)).toBe(0);
            const sut = tsgitVerdicts;

            // Act
            const result = await sut(site);

            // Assert
            expect(result).toEqual(gitVerdicts(site));
          },
          ROW_TIMEOUT,
        );
      });
    });

    describe('Given a raw directory its own bytes ignore, beside a new file', () => {
      const seed = (): string => {
        const site = seedSite();
        const script =
          'raw="$(printf \'d\\351\')"; echo "$raw/" > .git/info/exclude' +
          ' && mkdir "$raw" && echo b > "$raw/built" && echo n > new';
        expect(gitExitOf(site, script)).toBe(0);
        return site;
      };

      const run = async (site: string, act: (repo: Repository) => Promise<unknown>) => {
        const repo = await openRepository({ cwd: path.join(site, 'repo') });
        try {
          return await act(repo);
        } finally {
          await repo.dispose();
        }
      };

      describe('When status runs', () => {
        it(
          'Then it lists what git lists',
          async () => {
            // Arrange
            const site = seed();
            const sut = (repo: Repository) => repo.status();

            // Act
            const result = await run(site, sut);

            // Assert
            expect(printed(site, 'git status --porcelain')).toBe('?? new\n');
            expect(result).toMatchObject({ untracked: ['new'] });
          },
          ROW_TIMEOUT,
        );
      });

      describe('When the whole tree is added', () => {
        it(
          'Then the index is the one git writes',
          async () => {
            // Arrange
            const [ours, theirs] = [seed(), seed()];
            const sut = (repo: Repository) => repo.add(['.']);

            // Act
            await run(ours, sut);

            // Assert
            printed(theirs, 'git add .');
            expect(printed(ours, 'git ls-files -s')).toBe(printed(theirs, 'git ls-files -s'));
          },
          ROW_TIMEOUT,
        );
      });
    });
  },
);
