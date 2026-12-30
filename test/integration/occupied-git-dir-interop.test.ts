/**
 * Cross-tool interop — `clone` and `init` over a git directory that already holds something:
 * git and tsgit answer alike and leave the same files. And two clones to one place: the second
 * is refused while the first waits for its peer.
 *
 * @proves
 *   surface:        clone, init, submodule.update
 *   bucket:         cross-tool-interop
 *   unique:         what clone refuses and what init keeps in a git directory that has no HEAD, and who owns one that two clones want
 *   interopSurface: clone, init, submodule
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createNodeContext } from '../../src/adapters/node/node-adapter.js';
import { clone } from '../../src/application/commands/clone.js';
import { init } from '../../src/application/commands/init.js';
import { submoduleUpdate } from '../../src/application/commands/submodule.js';
import { disposePackRegistry } from '../../src/application/primitives/read-object.js';
import type { Context } from '../../src/ports/context.js';
import { backendTransport } from './http-backend-transport.js';
import { GIT_AVAILABLE } from './interop-helpers.js';
import { POSIX } from './merge-twin-fixtures.js';
import {
  based,
  PEER_URL,
  registered,
  removeSites,
  runBoth,
  SECOND,
  spawnGit,
  theirs,
  upstream,
} from './submodule-gitfile-fixtures.js';

const ROW_TIMEOUT = 60_000;
const DONE = 0;
const FATAL = 128;
const NOWHERE_URL = 'http://peer.example/none/.git';

type Seed = (dir: string) => void;

/** A repository with a commit and a remote of its own, its HEAD moved away. */
const withoutHead: Seed = (dir) => {
  based(dir);
  theirs(dir, 'config', 'remote.mine.url', 'http://mine');
  renameSync(path.join(dir, '.git/HEAD'), path.join(path.dirname(dir), 'HEAD'));
};

/** A git directory of `files` and nothing else. */
const gitDirOf =
  (files: Readonly<Record<string, string>>): Seed =>
  (dir) => {
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(dir, '.git', name);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, text);
    }
  };

const OWN_SETTINGS = '[remote "mine"]\n\turl = x\n[user]\n\tkeep = me\n';

/** git refuses the work tree or, when only `.git` is asked, the git directory. */
const occupied = { code: 'TARGET_DIRECTORY_NOT_EMPTY', path: expect.stringMatching(/work$/) };

afterAll(removeSites);

describe.skipIf(!GIT_AVAILABLE || !POSIX)('clone over a git directory without HEAD', () => {
  describe.each([
    { given: 'a repository without its HEAD', seed: withoutHead, url: PEER_URL },
    { given: 'a repository without its HEAD, no peer', seed: withoutHead, url: NOWHERE_URL },
    { given: 'a config alone', seed: gitDirOf({ config: OWN_SETTINGS }), url: PEER_URL },
  ])('Given $given', ({ seed, url }) => {
    describe('When clone runs', () => {
      it(
        'Then both tools refuse and leave everything as it was',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(seed, ['clone', '-q', url, '.'], (ctx) => clone(ctx, { url }));

          // Assert
          const { git, ours } = result;
          const configIn = (dir: string) => readFileSync(path.join(dir, '.git/config'), 'utf8');
          expect(git.exitCodes).toEqual([FATAL]);
          expect(ours.attempts).toEqual([{ error: occupied }]);
          expect(ours.state).toEqual(git.state);
          expect(configIn(ours.dir)).toBe(configIn(git.dir));
        },
        ROW_TIMEOUT,
      );
    });
  });
});

describe.skipIf(!GIT_AVAILABLE || !POSIX)('init over a git directory without HEAD', () => {
  const SHA256 = '[core]\n\trepositoryformatversion = 1\n[extensions]\n\tobjectformat = sha256\n';
  describe.each([
    { given: 'a repository without its HEAD', seed: withoutHead },
    { given: 'a config with settings of its own', seed: gitDirOf({ config: OWN_SETTINGS }) },
    { given: 'a config that says bare', seed: gitDirOf({ config: '[core]\n\tbare = true\n' }) },
    { given: 'an empty config', seed: gitDirOf({ config: '' }) },
    { given: 'a config that records sha256', seed: gitDirOf({ config: SHA256 }) },
    {
      given: 'a config that records sha1 and version 1',
      seed: gitDirOf({ config: SHA256.replace('sha256', 'sha1') }),
    },
    {
      given: 'a description and an exclude file',
      seed: gitDirOf({ description: 'own\n', 'info/exclude': 'own\n' }),
    },
  ])('Given $given', ({ seed }) => {
    describe('When init runs', () => {
      it(
        'Then both tools keep what is there and add the same',
        async () => {
          // Arrange
          const sut = runBoth;

          // Act
          const result = await sut(seed, ['init', '-q', '-b', 'main'], (ctx) => init(ctx));

          // Assert
          const { git, ours } = result;
          const keptIn = (dir: string) =>
            ['HEAD', 'description', 'info/exclude'].map((name) =>
              readFileSync(path.join(dir, '.git', name), 'utf8'),
            );
          expect(git.exitCodes).toEqual([DONE]);
          expect(ours.attempts).toEqual([{ result: expect.anything() }]);
          expect(ours.state).toEqual(git.state);
          expect(keptIn(ours.dir)).toEqual(keptIn(git.dir));
        },
        ROW_TIMEOUT,
      );
    });
  });

  const VERSION_1 = '[core]\n\trepositoryformatversion = 1\n';
  describe.each([
    { given: 'cannot be parsed', config: '[core\n', code: 'CONFIG_PARSE_ERROR' },
    {
      given: 'records a version above 1',
      config: '[core]\n\trepositoryformatversion = 5\n',
      code: 'REPOSITORY_FORMAT_VERSION_UNSUPPORTED',
    },
    {
      given: 'records an extension nobody knows',
      config: `${VERSION_1}[extensions]\n\tfoo = 1\n`,
      code: 'REPOSITORY_EXTENSIONS_UNSUPPORTED',
    },
    {
      given: 'records an extension its version has not',
      config: '[core]\n\trepositoryformatversion = 0\n[extensions]\n\tobjectformat = sha256\n',
      code: 'REPOSITORY_EXTENSIONS_UNSUPPORTED',
    },
  ])('Given a config that $given', ({ config, code }) => {
    describe('When init runs', () => {
      it(
        'Then both tools refuse and leave everything as it was',
        async () => {
          // Arrange
          const sut = runBoth;
          const seed = gitDirOf({ config });

          // Act
          const result = await sut(seed, ['init', '-q', '-b', 'main'], (ctx) => init(ctx));

          // Assert
          const { git, ours } = result;
          expect(git.exitCodes).toEqual([FATAL]);
          expect(ours.attempts).toEqual([{ error: expect.objectContaining({ code }) }]);
          expect(ours.state).toEqual(git.state);
        },
        ROW_TIMEOUT,
      );
    });
  });
});

const PEERS = [
  { peer: 'that fails', url: NOWHERE_URL, answers: false },
  { peer: 'that answers', url: PEER_URL, answers: true },
];

/** A context whose first request waits for `during`. */
const waiting = (dir: string, during: () => void): Context => {
  const transport = backendTransport(path.dirname(upstream));
  let ran = false;
  return {
    ...createNodeContext({ workDir: dir }),
    transport: {
      request: (request) => {
        if (!ran) {
          ran = true;
          during();
        }
        return transport.request(request);
      },
    },
  };
};

/** Whether the call answered, its files closed. */
const isAnswered = async (ctx: Context, call: (ctx: Context) => Promise<unknown>) => {
  try {
    await call(ctx);
    return true;
  } catch {
    return false;
  } finally {
    await disposePackRegistry(ctx);
  }
};

const newDirectory = (): string => mkdtempSync(path.join(path.dirname(upstream), 'clones-'));

/** git's own first clone: a peer script runs the second one, then fails or serves. */
const gitClonesTwice = (site: string, dir: string, answers: boolean) => {
  const script = path.join(site, 'peer.sh');
  const code = path.join(site, 'second');
  const end = answers ? 'exec git-upload-pack "$@"' : 'exit 1';
  writeFileSync(
    script,
    `#!/bin/sh\ngit clone -q '${upstream}' '${dir}'\necho $? >'${code}'\n${end}\n`,
  );
  chmodSync(script, 0o755);
  const first = spawnGit(site, ['clone', '-q', '-u', script, `file://${upstream}`, dir]);
  return { answered: first.exitCode === DONE, second: Number(readFileSync(code, 'utf8')) };
};

describe.skipIf(!GIT_AVAILABLE || !POSIX)('two clones to one place', () => {
  describe.each(PEERS)('Given a peer $peer', ({ url, answers }) => {
    describe('When git clones there while the first clone waits for it', () => {
      it(
        'Then the second is refused and the first ends as if alone, in both tools',
        async () => {
          // Arrange
          const sut = clone;
          const site = newDirectory();
          const [gitDir, dir] = [path.join(site, 'git'), path.join(site, 'ours')];
          const seconds: Array<number | null> = [];
          const ctx = waiting(dir, () =>
            seconds.push(spawnGit(site, ['clone', '-q', upstream, dir]).exitCode),
          );

          // Act
          const result = await isAnswered(ctx, (first) => sut(first, { url }));

          // Assert
          const git = gitClonesTwice(site, gitDir, answers);
          expect(git).toEqual({ answered: answers, second: FATAL });
          expect({ answered: result, second: seconds[0] }).toEqual(git);
          expect(existsSync(dir)).toBe(existsSync(gitDir));
          expect(existsSync(dir) && theirs(dir, 'config', 'remote.origin.url').trim()).toBe(
            answers && url,
          );
        },
        ROW_TIMEOUT,
      );
    });

    describe('When git clones into the module directory while submodule update waits for it', () => {
      it(
        'Then the second is refused and the update ends as if alone',
        async () => {
          // Arrange
          const sut = submoduleUpdate;
          const dir = path.join(newDirectory(), 'work');
          registered(dir, [{ name: 'a', path: 'a', pin: SECOND }]);
          theirs(dir, 'config', 'submodule.a.url', url);
          const module = path.join(dir, '.git/modules/a');
          const seconds: Array<number | null> = [];
          const ctx = waiting(dir, () =>
            seconds.push(spawnGit(dir, ['clone', '-q', '--bare', upstream, module]).exitCode),
          );

          // Act
          const result = await isAnswered(ctx, (first) => sut(first, { init: true }));

          // Assert
          expect(seconds).toEqual([FATAL]);
          expect(result).toBe(answers);
          expect(existsSync(module)).toBe(answers);
          expect(existsSync(path.join(dir, 'a/b'))).toBe(answers);
        },
        ROW_TIMEOUT,
      );
    });
  });
});

describe.skipIf(!GIT_AVAILABLE || !POSIX)('clone into a link to an empty directory', () => {
  describe.each(PEERS)('Given a peer $peer', ({ url, answers }) => {
    describe('When a bare clone runs', () => {
      it(
        'Then both tools clone behind the link, or leave the directory empty',
        async () => {
          // Arrange
          const sut = clone;
          const [gitSite, site] = [newDirectory(), newDirectory()];
          for (const one of [gitSite, site]) {
            mkdirSync(path.join(one, 'real'));
            symlinkSync('real', path.join(one, 'link'));
          }
          const link = path.join(site, 'link');
          const base = waiting(link, () => undefined);
          const { workDir: _none, ...bare } = base.layout;
          const ctx: Context = { ...base, layout: { ...bare, gitDir: link, bare: true } };

          // Act
          const result = await isAnswered(ctx, (first) => sut(first, { url, bare: true }));

          // Assert
          const git = spawnGit(gitSite, ['clone', '-q', '--bare', url, 'link']);
          const headIn = (one: string): string | undefined => {
            const real = path.join(one, 'real');
            return readdirSync(real).length === 0 ? undefined : theirs(real, 'rev-parse', 'HEAD');
          };
          expect(result).toBe(answers);
          expect(git.exitCode === DONE).toBe(answers);
          expect(headIn(site)).toBe(headIn(gitSite));
        },
        ROW_TIMEOUT,
      );
    });
  });
});
