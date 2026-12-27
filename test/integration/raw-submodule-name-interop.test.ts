/**
 * Cross-tool interop — a submodule whose name holds a byte that is not UTF-8.
 *
 * @proves
 *   surface:        submodule.update, submodule.deinit, rm
 *   bucket:         cross-tool-interop
 *   unique:         the git directory of a raw submodule name gets git's state on Linux
 *   interopSurface: submodule
 */
import { rmSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { absorbGitDirs } from '../../src/application/commands/internal/submodule-absorb.js';
import { rm } from '../../src/application/commands/rm.js';
import {
  submoduleDeinit,
  submoduleSync,
  submoduleUpdate,
} from '../../src/application/commands/submodule.js';
import { createLeadingPathScanner } from '../../src/application/primitives/internal/symlinked-leading-path.js';
import type { FilePath } from '../../src/domain/objects/index.js';
import type { Context } from '../../src/ports/context.js';
import { GIT_AVAILABLE, runGit } from './interop-helpers.js';
import {
  contextOf,
  ENV,
  freshClone,
  gitmodules,
  RAW_NAME,
  removeSites,
  seedSuperproject,
  stateOf,
  theirs,
  upstream,
} from './raw-submodule-name-fixtures.js';

const ROW_TIMEOUT = 60_000;
interface RawRow {
  readonly label: string;
  readonly seed: (dir: string) => void;
  readonly theirs: ReadonlyArray<string>;
  readonly ours: (ctx: Context) => Promise<unknown>;
  /** A key of the module's config that differs from git's for a plain name too. */
  readonly skippedKey?: string;
}

const seedNothing = (): void => {};
const seedCheckout = (dir: string): void => theirs(dir, 'submodule', '-q', 'update', '--init');
const seedEmbedded = (dir: string): void => {
  rmSync(path.join(dir, 'm'), { recursive: true });
  runGit(['clone', '-q', upstream, path.join(dir, 'm')], { env: ENV });
};

const absorb = (ctx: Context): Promise<void> =>
  absorbGitDirs(
    ctx,
    createLeadingPathScanner(ctx),
    ['m' as FilePath],
    [{ name: RAW_NAME, path: 'm' }],
  );

const RAW_ROWS: ReadonlyArray<RawRow> = [
  {
    label: 'submodule.update with init',
    seed: seedNothing,
    theirs: ['submodule', '-q', 'update', '--init'],
    ours: (ctx) => submoduleUpdate(ctx, { init: true }),
    skippedKey: 'logallrefupdates',
  },
  {
    label: 'submodule.sync',
    seed: (dir) => {
      seedCheckout(dir);
      writeFileSync(path.join(dir, '.gitmodules'), gitmodules('http://peer.example/moved'));
    },
    theirs: ['submodule', '-q', 'sync'],
    ours: (ctx) => submoduleSync(ctx),
  },
  {
    label: 'submodule.deinit',
    seed: seedCheckout,
    theirs: ['submodule', '-q', 'deinit', 'm'],
    ours: (ctx) => submoduleDeinit(ctx, { paths: ['m'] }),
    skippedKey: 'worktree',
  },
  {
    label: 'the absorption of an embedded repository',
    seed: seedEmbedded,
    theirs: ['submodule', '-q', 'absorbgitdirs'],
    ours: absorb,
  },
  {
    label: 'rm of an embedded repository',
    seed: seedEmbedded,
    theirs: ['rm', '-q', 'm'],
    ours: (ctx) => rm(ctx, ['m']),
  },
];

beforeAll(() => {
  if (GIT_AVAILABLE) seedSuperproject();
}, ROW_TIMEOUT);

afterAll(removeSites);

describe.skipIf(!GIT_AVAILABLE || process.platform !== 'linux')(
  'raw submodule name interop, on a host that names it',
  () => {
    describe.each(RAW_ROWS)(
      'Given a raw name beside the module directory of the lossy one',
      ({ label, seed, theirs: args, ours: act, skippedKey }) => {
        describe(`When ${label} runs`, () => {
          it(
            'Then it leaves what git leaves',
            async () => {
              // Arrange
              const peer = freshClone();
              const own = freshClone();
              seed(peer);
              seed(own);
              theirs(peer, ...args);
              const sut = act;

              // Act
              await sut(contextOf(own));

              // Assert
              const result = stateOf(own, skippedKey);
              expect(result).toStrictEqual(stateOf(peer, skippedKey));
              expect(result.modules).toStrictEqual(['s\xe9', 's\xef\xbf\xbd']);
            },
            ROW_TIMEOUT,
          );
        });
      },
    );
  },
);
