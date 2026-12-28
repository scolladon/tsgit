import { chmod, mkdtemp, readdir, rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TestProject } from 'vitest/node';

import { runRootPid } from '../../temp-run-root.ts';
import setUpTempRoot from '../../vitest-temp-root.setup.ts';

// Root ignores permission bits and Windows has none: no removal can be refused there.
const CANNOT_BE_REFUSED = process.platform === 'win32' || process.getuid?.() === 0;
const TEMP_VARIABLES = ['TMPDIR', 'TMP', 'TEMP'] as const;

const rootProject = { isRootProject: () => true } as TestProject;
const childProject = { isRootProject: () => false } as TestProject;

let base: string;

const tempVariables = (): readonly (string | undefined)[] =>
  TEMP_VARIABLES.map((name) => process.env[name]);

// The sweep reads the temp directory: it must be the one of the test, never the
// one of the system, before any row calls the setup.
beforeEach(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), 'tsgit-temp-root-setup-test-'));
  for (const name of TEMP_VARIABLES) vi.stubEnv(name, base);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await chmod(base, 0o755);
  await rm(base, { recursive: true, force: true });
});

const rejectionOf = async (action: Promise<unknown> | undefined): Promise<unknown> => {
  try {
    await action;
  } catch (err) {
    return err;
  }
  return undefined;
};

describe('the vitest temp root setup', () => {
  describe('Given the root project', () => {
    describe('When the setup runs', () => {
      it('Then the three temp variables name one new run root of this process', async () => {
        // Arrange
        const sut = setUpTempRoot;

        // Act
        await sut(rootProject);

        // Assert
        const [name = '', ...others] = await readdir(base);
        const root = path.join(base, name);
        expect(others).toEqual([]);
        expect(runRootPid(name)).toBe(process.pid);
        expect(tempVariables()).toEqual([root, root, root]);
      });
    });

    describe('When its teardown runs', () => {
      it('Then the three temp variables are back and the root is gone', async () => {
        // Arrange
        const sut = setUpTempRoot;
        const teardown = await sut(rootProject);

        // Act
        await teardown?.();

        // Assert
        expect(tempVariables()).toEqual([base, base, base]);
        await expect(readdir(base)).resolves.toEqual([]);
      });
    });

    describe('When its teardown cannot remove the root', () => {
      it.skipIf(CANNOT_BE_REFUSED)(
        'Then it rejects with the path of the root, and the variables are already back',
        async () => {
          // Arrange
          const sut = setUpTempRoot;
          const teardown = await sut(rootProject);
          const root = process.env.TMPDIR;
          await chmod(base, 0o555);

          // Act
          const caught = await rejectionOf(teardown?.());

          // Assert
          expect((caught as Error).message).toContain(`could not remove ${root}: `);
          expect(tempVariables()).toEqual([base, base, base]);
        },
      );
    });
  });

  describe('Given a project that is not the root one', () => {
    describe('When the setup runs', () => {
      it('Then it creates nothing and has nothing to tear down', async () => {
        // Arrange
        const sut = setUpTempRoot;

        // Act
        const result = await sut(childProject);

        // Assert
        expect(result).toBeUndefined();
        expect(tempVariables()).toEqual([base, base, base]);
        await expect(readdir(base)).resolves.toEqual([]);
      });
    });
  });
});
