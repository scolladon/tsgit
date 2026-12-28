/**
 * Regression tripwire for the interop spawn env. Proves that `git` spawned
 * through the shared helper reads NO ambient config across the vectors the
 * helper closes — the developer's global `~/.gitconfig`, system config, the
 * XDG config root, and any inherited `GIT_*` runner state — and answers in
 * English whatever the host's language.
 *
 * Each vector is guarded independently so dropping any one of the helper's
 * isolation moves trips a test: the config-discovery keys (`HOME`,
 * `GIT_CONFIG_NOSYSTEM`, `XDG_CONFIG_HOME`) and the `GIT_*`-scrub that leaves
 * exactly the two deliberately re-added keys in the spawn env. Behaviour
 * probes assert ABSENCE, never a specific leaked value (a leaked value only
 * ever passes on one author's machine); the system probe injects its own
 * config so it proves the closure on any machine, not only one that happens to
 * carry an ambient system setting.
 *
 * @proves
 *   surface: interopHelpers.spawnEnv
 *   bucket:  coverage-gap
 *   unique:  the shared git spawn helper closes every ambient-config vector git would otherwise read, one guard per vector
 */
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  GIT_AVAILABLE,
  isPrivateToThisAccount,
  runGit,
  runGitEnv,
  tryRunGit,
  tryRunGitWithExit,
} from './interop-helpers.js';

const initScratchRepository = async (prefix: string): Promise<string> => {
  const repo = await mkdtemp(path.join(os.tmpdir(), prefix));
  runGit(['init', '-q', repo]);
  return repo;
};

describe.skipIf(!GIT_AVAILABLE)('interop-env-hardening', () => {
  describe('Given the hardened interop spawn env', () => {
    describe('When git probes a key a developer commonly sets in global config', () => {
      it('Then no value resolves (the global ~/.gitconfig is not read)', () => {
        // Arrange & Act
        const result = tryRunGit(['config', '--get', 'merge.conflictStyle']);

        // Assert
        expect(result.ok).toBe(false);
        expect(result.stdout).toBe('');
      });
    });

    describe('When a system config carrying a sentinel is injected via GIT_CONFIG_SYSTEM', () => {
      let systemConfig: string;
      let systemConfigDir: string;

      beforeAll(async () => {
        systemConfigDir = await mkdtemp(path.join(os.tmpdir(), 'tsgit-interop-env-sys-'));
        systemConfig = path.join(systemConfigDir, 'config');
        await writeFile(systemConfig, '[credential]\n\thelper = sentinel-should-not-be-read\n');
      });

      afterAll(async () => {
        await rm(systemConfigDir, { recursive: true, force: true });
      });

      it('Then GIT_CONFIG_NOSYSTEM keeps it unread (system vector closed)', () => {
        // Arrange & Act
        const result = tryRunGit(['config', '--get', 'credential.helper'], {
          env: { ...runGitEnv(), GIT_CONFIG_SYSTEM: systemConfig },
        });

        // Assert
        expect(result.ok).toBe(false);
        expect(result.stdout).toBe('');
      });
    });

    describe('When inspecting the spawn env HOME', () => {
      it('Then it points at a non-existent path under the tmp dir (global vector closed)', () => {
        // Arrange & Act
        const home = runGitEnv().HOME;

        // Assert
        expect(home).toBeDefined();
        expect(home?.startsWith(os.tmpdir())).toBe(true);
        expect(existsSync(home as string)).toBe(false);
      });
    });

    describe('When inspecting the spawn env XDG config root', () => {
      it('Then it is redirected under the isolated HOME (XDG vector closed)', () => {
        // Arrange & Act
        const env = runGitEnv();

        // Assert
        expect(env.XDG_CONFIG_HOME).toBe(path.join(env.HOME as string, '.config'));
      });
    });

    describe('When git refuses under a host whose language is not English', () => {
      it('Then its message is still in English (language vector closed)', () => {
        // Arrange
        const french = { LANG: 'fr_FR.UTF-8', LC_ALL: 'fr_FR.UTF-8' };
        const sut = tryRunGitWithExit;

        // Act
        const result = sut(['rev-parse', '--verify', 'nope'], {
          env: { ...runGitEnv(), ...french },
        });

        // Assert
        expect(result.stderr).toBe('fatal: Needed a single revision\n');
        expect(runGitEnv().LANGUAGE).toBe('en');
      });
    });

    describe('When inspecting the spawn env GIT_* keys', () => {
      it('Then only the deliberate GIT_* keys survive and the ceiling guard is os.tmpdir()', () => {
        // Arrange & Act
        const env = runGitEnv();

        // Assert
        const gitKeys = Object.keys(env).filter((k) => k.startsWith('GIT_'));
        expect(gitKeys.sort()).toEqual([
          'GIT_CEILING_DIRECTORIES',
          'GIT_CONFIG_COUNT',
          'GIT_CONFIG_GLOBAL',
          'GIT_CONFIG_KEY_0',
          'GIT_CONFIG_KEY_1',
          'GIT_CONFIG_KEY_2',
          'GIT_CONFIG_NOSYSTEM',
          'GIT_CONFIG_VALUE_0',
          'GIT_CONFIG_VALUE_1',
          'GIT_CONFIG_VALUE_2',
        ]);
        expect(env.GIT_CEILING_DIRECTORIES).toBe(os.tmpdir());
      });

      it('Then the injected config triple is exactly the auto-maintenance switches, off', () => {
        // Arrange & Act
        const env = runGitEnv();
        const injected = Object.fromEntries(
          Array.from({ length: Number(env.GIT_CONFIG_COUNT) }, (_unused, index) => [
            env[`GIT_CONFIG_KEY_${index}`] as string,
            env[`GIT_CONFIG_VALUE_${index}`] as string,
          ]),
        );

        // Assert — pinned by MEANING, not just by key count: a future edit that
        // renumbers the triple or flips a value to `true` reintroduces the
        // detached `gc --auto` these exist to suppress.
        expect(injected).toEqual({
          'gc.auto': '0',
          'gc.autoDetach': 'false',
          'maintenance.auto': 'false',
        });
      });
    });
  });

  describe('Given a repository naming no identity of its own', () => {
    let repo: string;

    beforeAll(async () => {
      repo = await initScratchRepository('tsgit-interop-env-ident-');
    });

    afterAll(async () => {
      await rm(repo, { recursive: true, force: true });
    });

    describe('When git resolves the committer', () => {
      it('Then it is the fixed fallback identity, whatever the account running it', () => {
        // Arrange
        const sut = ['-C', repo, 'var', 'GIT_COMMITTER_IDENT'];

        // Act
        const result = tryRunGitWithExit(sut);

        // Assert
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toMatch(/^A U Thor <author@example\.com> /);
      });
    });
  });

  describe('Given a repository configuring its own user.name', () => {
    let repo: string;

    beforeAll(async () => {
      repo = await initScratchRepository('tsgit-interop-env-own-ident-');
      runGit(['-C', repo, 'config', 'user.name', 'Repo Owner']);
    });

    afterAll(async () => {
      await rm(repo, { recursive: true, force: true });
    });

    describe('When git resolves the author', () => {
      it('Then the repository name wins over the fallback one', () => {
        // Arrange
        const sut = ['-C', repo, 'var', 'GIT_AUTHOR_IDENT'];

        // Act
        const result = tryRunGitWithExit(sut);

        // Assert
        expect(result.stdout).toMatch(/^Repo Owner <author@example\.com> /);
      });
    });
  });

  describe('Given a stdin payload larger than the pipe buffer', () => {
    describe('When git exits before draining it', () => {
      it("Then git's own exit code and stderr are reported, not the EPIPE", () => {
        // Arrange
        const overPipeBuffer = 'x'.repeat(4 * 1024 * 1024);
        const missingDir = path.join(os.tmpdir(), 'tsgit-interop-epipe-missing-dir');

        // Act
        const result = tryRunGitWithExit(['-C', missingDir, 'cat-file', '--batch'], {
          input: overPipeBuffer,
        });

        // Assert
        expect(result).toEqual({
          stdout: '',
          stderr: `fatal: cannot change to '${missingDir}': No such file or directory\n`,
          exitCode: 128,
        });
      });
    });
  });
});

describe('interop identity config directory', () => {
  const OPEN_TO_EVERYONE = 0o777;
  const PRIVATE = 0o700;
  let base: string;

  beforeAll(async () => {
    base = await mkdtemp(path.join(os.tmpdir(), 'tsgit-identity-dir-'));
  });

  afterAll(async () => {
    await rm(base, { recursive: true, force: true });
  });

  describe.each([
    { label: 'a directory only this account can enter', mode: PRIVATE, expected: true },
    { label: 'a directory every account can write', mode: OPEN_TO_EVERYONE, expected: false },
  ])('Given $label', ({ mode, expected }) => {
    describe('When it is checked before holding the identity config', () => {
      it(`Then it is ${expected ? 'accepted' : 'refused'}`, async () => {
        // Arrange
        const dir = await mkdtemp(path.join(base, 'dir-'));
        await chmod(dir, mode);

        const sut = isPrivateToThisAccount;

        // Act
        const result = sut(dir);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });

  describe('Given a regular file where the directory should be', () => {
    describe('When it is checked before holding the identity config', () => {
      it('Then it is refused', async () => {
        // Arrange
        const file = path.join(base, 'not-a-directory');
        await writeFile(file, '');

        const sut = isPrivateToThisAccount;

        // Act
        const result = sut(file);

        // Assert
        expect(result).toBe(false);
      });
    });
  });
});
