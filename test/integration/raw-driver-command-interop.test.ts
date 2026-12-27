/**
 * Cross-tool interop — a configured filter or merge driver whose program holds a byte that is not
 * UTF-8, beside an executable that has its U+FFFD spelling.
 *
 * @proves
 *   surface:        add.filters
 *   bucket:         cross-tool-interop
 *   unique:         a driver git runs by its raw name never becomes the program of the decoded name, on Linux
 *   interopSurface: add, merge
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { GIT_AVAILABLE, GIT_SPAWN_TIMEOUT_MS } from './interop-helpers.js';
import { root, seedSite } from './raw-worktree-path-fixtures.js';
import { DATED_ENV } from './rebase-patch-fixtures.js';

const ROW_TIMEOUT = 60_000;

/** Two programs that each write their own word to `../ran`; `$raw` is the configured one. */
const PROGRAMS = `
raw="$(printf 'drv\\351')"; twin="$(printf 'drv\\357\\277\\275')"
printf '#!/bin/sh\\necho raw >> "%s/../ran"\\ncat\\n' "$PWD" > "../$raw"
printf '#!/bin/sh\\necho twin >> "%s/../ran"\\ncat\\n' "$PWD" > "../$twin"
chmod +x "../$raw" "../$twin"
`;

const shell = (site: string, script: string) =>
  spawnSync('sh', ['-c', script], {
    cwd: path.join(site, 'repo'),
    env: DATED_ENV,
    timeout: GIT_SPAWN_TIMEOUT_MS,
  });

const ranIn = (site: string): string | undefined => {
  const log = path.join(site, 'ran');
  return existsSync(log) ? readFileSync(log, 'utf8') : undefined;
};

interface Row {
  readonly driver: string;
  readonly seed: string;
  readonly theirs: string;
  readonly ours: (repo: Repository) => Promise<unknown>;
  /** Printed by the shell where the driver did not start. */
  readonly left: { readonly script: string; readonly expected: string };
}

const UNFILTERED = { script: 'git cat-file blob :a', expected: 'a\n' };

const FILTERED = "echo 'a filter=f' > .gitattributes && echo a > a";

const ROWS: ReadonlyArray<Row> = [
  {
    driver: 'clean filter',
    seed: `git config filter.f.clean "../$raw" && ${FILTERED}`,
    theirs: 'git add a',
    ours: (repo) => repo.add(['a']),
    left: UNFILTERED,
  },
  {
    driver: 'filter process',
    seed: `git config filter.f.process "../$raw" && ${FILTERED}`,
    theirs: 'git add a',
    ours: (repo) => repo.add(['a']),
    left: UNFILTERED,
  },
  {
    driver: 'merge driver',
    seed:
      'git config merge.m.driver "../$raw < /dev/null"' +
      " && echo 'c merge=m' > .gitattributes && git add . && git commit -q -m attributes" +
      ' && git checkout -q -b other && echo theirs > c && git commit -q -a -m theirs' +
      ' && git checkout -q main && echo ours > c && git commit -q -a -m ours',
    theirs: 'git merge -q -m merged other',
    ours: (repo) => repo.merge.run({ rev: 'other', message: 'merged' }),
    left: { script: 'git ls-files -u | cut -f2 | sort -u && cat c', expected: 'c\nours\n' },
  },
];

/** A program name that is not UTF-8 exists on Linux alone. */
const HOLDS_RAW_BYTES = process.platform === 'linux';

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!GIT_AVAILABLE || !HOLDS_RAW_BYTES)('raw driver command, interop', () => {
  describe.each(ROWS)(
    'Given a $driver whose program is not UTF-8',
    ({ seed, theirs, ours, left }) => {
      describe('When the driver is asked for', () => {
        it(
          'Then git runs it, and tsgit goes on without it or its decoded twin',
          async () => {
            // Arrange
            const [theirSite, ourSite] = [seedSite(), seedSite()];
            for (const site of [theirSite, ourSite]) {
              expect(shell(site, `${PROGRAMS}\n${seed}`).status).toBe(0);
            }
            const repo = await openRepository({ cwd: path.join(ourSite, 'repo') });
            const sut = ours;

            // Act
            await sut(repo);
            await repo.dispose();

            // Assert
            shell(theirSite, theirs);
            expect(ranIn(theirSite)).toMatch(/^(?:raw\n)+$/);
            expect(ranIn(ourSite)).toBeUndefined();
            expect(shell(ourSite, left.script).stdout.toString()).toBe(left.expected);
          },
          ROW_TIMEOUT,
        );
      });
    },
  );
});
