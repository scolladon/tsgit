/**
 * Cross-tool interop — `clone` and `init` over a git directory that already holds something:
 * git and tsgit answer alike and leave the same files.
 *
 * @proves
 *   surface:        clone, init
 *   bucket:         cross-tool-interop
 *   unique:         what clone refuses and what init keeps in a git directory that has no HEAD
 *   interopSurface: clone, init
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { clone } from '../../src/application/commands/clone.js';
import { init } from '../../src/application/commands/init.js';
import { GIT_AVAILABLE } from './interop-helpers.js';
import { POSIX } from './merge-twin-fixtures.js';
import { based, PEER_URL, removeSites, runBoth, theirs } from './submodule-gitfile-fixtures.js';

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
