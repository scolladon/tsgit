/**
 * Cross-tool interop — a submodule whose name holds a byte that is not UTF-8.
 *
 * @proves
 *   surface:        submodule.update, submodule.deinit, rm
 *   bucket:         cross-tool-interop
 *   unique:         the git directory of a raw submodule name gets git's state on Linux; a host that cannot name it refuses
 *   interopSurface: submodule
 */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createNodeContext } from '../../src/adapters/node/node-adapter.js';
import { absorbGitDirs } from '../../src/application/commands/internal/submodule-absorb.js';
import { rm } from '../../src/application/commands/rm.js';
import {
  submoduleDeinit,
  submoduleSync,
  submoduleUpdate,
} from '../../src/application/commands/submodule.js';
import { createLeadingPathScanner } from '../../src/application/primitives/internal/symlinked-leading-path.js';
import { TsgitError } from '../../src/domain/error.js';
import type { FilePath } from '../../src/domain/objects/index.js';
import type { Context } from '../../src/ports/context.js';
import { backendTransport } from './http-backend-transport.js';
import { GIT_AVAILABLE, runGit } from './interop-helpers.js';
import { commitAll, DATED_ENV, git, gitlink, write } from './rebase-patch-fixtures.js';

const ROW_TIMEOUT = 60_000;
const RAW_NAME = 's\uDCE9';
const REPLACED = 's\uFFFD';
const PEER_URL = 'http://peer.example/up/.git';
const gitmodules = (url: string): Buffer =>
  Buffer.from(`[submodule "s\xe9"]\n\tpath = m\n\turl = ${url}\n`, 'latin1');
/** macOS refuses to compile a raw byte as a regular expression in a UTF-8 locale. */
const ENV: NodeJS.ProcessEnv = { ...DATED_ENV, LC_ALL: 'C' };

const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tsgit-raw-submodule-')));
const upstream = path.join(root, 'up');
const superproject = path.join(root, 'super');
let made = 0;

const PEER_ARGS = [
  '-c',
  `url.${upstream}.insteadOf=${PEER_URL}`,
  '-c',
  'protocol.file.allow=always',
];

/** git's exit code for `args`, run in `dir` with the peer reached by its path. */
const gitExitOf = (dir: string, ...args: ReadonlyArray<string>): number | null =>
  spawnSync('git', [...PEER_ARGS, '-C', dir, ...args], { env: ENV }).status;

const theirs = (dir: string, ...args: ReadonlyArray<string>): void => {
  expect(gitExitOf(dir, ...args)).toBe(0);
};

/** A clone of the superproject, which already holds the module directory of the lossy name. */
const freshClone = (): string => {
  made += 1;
  const dir = path.join(root, `clone-${made}`);
  runGit(['clone', '-q', superproject, dir], { env: ENV });
  write(dir, `.git/modules/${REPLACED}/keep`, 'k\n');
  return dir;
};

const contextOf = (dir: string): Context => ({
  ...createNodeContext({ workDir: dir }),
  transport: backendTransport(root),
});

const latin1Of = (file: string | Buffer): string | undefined =>
  existsSync(file) ? readFileSync(file, 'latin1') : undefined;

/** The names in `dir` by their bytes, one Latin-1 character each. */
const namesIn = (dir: string): ReadonlyArray<string> | undefined =>
  existsSync(dir)
    ? readdirSync(dir, { encoding: 'buffer' })
        .map((name) => name.toString('latin1'))
        .sort()
    : undefined;

/** `config` without the line of `key`; the whole of it when there is no key. */
const configWithout = (config: string | undefined, key: string | undefined): string | undefined =>
  config
    ?.split('\n')
    .filter((line) => key === undefined || !line.startsWith(`\t${key} = `))
    .join('\n');

const stateOf = (dir: string, skippedKey?: string) => {
  const module = Buffer.from(path.join(dir, '.git/modules/s\xe9/'), 'latin1');
  const inModule = (file: string): Buffer => Buffer.concat([module, Buffer.from(file)]);
  return {
    modules: namesIn(path.join(dir, '.git/modules')),
    replaced: namesIn(path.join(dir, '.git/modules', REPLACED)),
    moduleHead: latin1Of(inModule('HEAD')),
    moduleConfig: configWithout(latin1Of(inModule('config')), skippedKey),
    config: latin1Of(path.join(dir, '.git/config')),
    gitmodules: latin1Of(path.join(dir, '.gitmodules')),
    gitfile: latin1Of(path.join(dir, 'm/.git')),
    checkout: namesIn(path.join(dir, 'm')),
    status: git(dir, 'status', '--porcelain'),
  };
};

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
  if (!GIT_AVAILABLE) return;
  for (const dir of [upstream, superproject]) runGit(['init', '-q', '-b', 'main', dir]);
  write(upstream, 'a.txt', 'hi\n');
  commitAll(upstream, 'up');
  mkdirSync(path.join(superproject, 'm'));
  gitlink(superproject, 'm', git(upstream, 'rev-parse', 'HEAD').trim());
  writeFileSync(path.join(superproject, '.gitmodules'), gitmodules(PEER_URL));
  git(superproject, 'add', '.gitmodules');
  git(superproject, 'commit', '-q', '-m', 'super');
}, ROW_TIMEOUT);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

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

describe.skipIf(!GIT_AVAILABLE || process.platform !== 'darwin')(
  'raw submodule name interop, on a host that cannot name it',
  () => {
    describe('Given a submodule that nothing has cloned', () => {
      describe('When submodule.update with init runs', () => {
        it(
          'Then it is refused, as git refuses it, with the name registered',
          async () => {
            // Arrange
            const peer = freshClone();
            const own = freshClone();
            const gitExit = gitExitOf(peer, 'submodule', '-q', 'update', '--init');
            const sut = submoduleUpdate;

            // Act
            let result: unknown;
            try {
              await sut(contextOf(own), { init: true });
              expect.unreachable();
            } catch (error) {
              if (!(error instanceof TsgitError)) throw error;
              result = error.data;
            }

            // Assert
            expect(gitExit).toBe(1);
            expect(result).toStrictEqual({
              code: 'UNSUPPORTED_OPERATION',
              operation: 'reach the git directory of a submodule',
              reason: 'the submodule name holds a byte that is not UTF-8',
            });
            expect(stateOf(own)).toStrictEqual(stateOf(peer));
          },
          ROW_TIMEOUT,
        );
      });
    });
  },
);
