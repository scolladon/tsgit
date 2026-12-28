import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  createRunRoot,
  findDeadRunRoots,
  redirectTempDir,
  removeRunRoot,
  runRootPid,
  sweepDeadRunRoots,
} from '../../temp-run-root.ts';

const ON_WINDOWS = process.platform === 'win32';
// Root ignores permission bits, so a row that needs a refusal cannot get one.
const CANNOT_BE_REFUSED = ON_WINDOWS || process.getuid?.() === 0;
// Past every PATH_MAX in use: 1024 on macOS, 4096 on Linux.
const LONG_PATH_SEGMENTS = Array.from({ length: 25 }, () => 'd'.repeat(200));
// Orders two concurrent removals the way that hurts: both reach `chmod`, then one
// of them deletes the root before the `chmod` of the other starts. Each wait is
// bounded, so a removal that never comes cannot hang the suite.
const RACING_CHMOD = `#!/bin/sh
wait_until() { n=0; until eval "$1" || [ "$n" -ge 500 ]; do sleep 0.01; n=$((n + 1)); done; }
if mkdir "$RACE_DIR/first" 2>/dev/null; then
  wait_until '[ -e "$RACE_DIR/second" ]'
else
  mkdir "$RACE_DIR/second"
  wait_until '[ ! -e "$ROOT_DIR" ]'
fi
PATH="$TOOLS_PATH" exec chmod "$@"
`;
const FAILING_CHMOD = '#!/bin/sh\necho "chmod refused" >&2\nexit 1\n';
const IDLE_RM = '#!/bin/sh\nexit 0\n';

const alive = (): boolean => true;
const dead = (): boolean => false;

let base: string;

beforeEach(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), 'tsgit-temp-run-root-test-'));
});

/**
 * Runs whatever the verdict of the test, and shares no code with the module
 * under test: some rows build trees `fs.rm` cannot remove.
 */
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (ON_WINDOWS) {
    await rm(base, { recursive: true, force: true });
    return;
  }
  execFileSync('chmod', ['-R', 'u+rwX', base]);
  execFileSync('rm', ['-rf', base]);
});

const makeRoot = async (name: string): Promise<string> => {
  const root = path.join(base, name);
  await mkdir(root);
  await writeFile(path.join(root, 'left.txt'), 'left');
  return root;
};

const makeLongPath = (root: string): void => {
  execFileSync(
    'sh',
    [
      '-c',
      'for c in "$@"; do mkdir "$c" && cd -P "$c" || exit 1; done',
      'sh',
      ...LONG_PATH_SEGMENTS,
    ],
    { cwd: root },
  );
};

const makeLockedDirectory = async (root: string): Promise<void> => {
  const locked = path.join(root, 'locked');
  await mkdir(locked);
  await writeFile(path.join(locked, 'f'), 'x');
  await chmod(locked, 0);
};

/** Puts each script before the system tool of the same name; the others stay the real ones. */
const replaceTools = async (scripts: Readonly<Record<string, string>>): Promise<string> => {
  const tools = path.join(base, 'tools');
  await mkdir(tools);
  for (const [name, script] of Object.entries(scripts)) {
    await writeFile(path.join(tools, name), script, { mode: 0o755 });
  }
  vi.stubEnv('TOOLS_PATH', process.env.PATH);
  vi.stubEnv('PATH', `${tools}${path.delimiter}${process.env.PATH}`);
  return tools;
};

const rejectionOf = async (action: Promise<unknown>): Promise<unknown> => {
  try {
    await action;
  } catch (err) {
    return err;
  }
  return undefined;
};

describe('runRootPid', () => {
  describe('Given the name of a directory entry', () => {
    describe('When runRootPid reads it', () => {
      it.each([
        { name: 'tsgit-run-74035-Qh2GiF', pid: 74035 },
        { name: 'tsgit-gc-74035-Qh2GiF', pid: undefined },
        { name: 'x-tsgit-run-74035-Qh2GiF', pid: undefined },
        { name: 'tsgit-run-0-Qh2GiF', pid: undefined },
        { name: 'tsgit-run-074035-Qh2GiF', pid: undefined },
        { name: 'tsgit-run-74035', pid: undefined },
        { name: 'tsgit-run-74035-Qh2Gi', pid: undefined },
        { name: 'tsgit-run-74035-Qh2GiFx', pid: undefined },
        { name: 'tsgit-run-74035-Qh2GiF.bak', pid: undefined },
      ])('Then $name gives $pid', ({ name, pid }) => {
        // Arrange
        const sut = runRootPid;

        // Act
        const result = sut(name);

        // Assert
        expect(result).toBe(pid);
      });
    });
  });
});

describe('createRunRoot', () => {
  describe('Given a base directory', () => {
    describe('When createRunRoot is called', () => {
      it('Then it creates a directory there whose name carries the pid of this process', async () => {
        // Arrange
        const sut = createRunRoot;

        // Act
        const result = await sut(base);

        // Assert
        expect(path.dirname(result)).toBe(base);
        expect(runRootPid(path.basename(result))).toBe(process.pid);
        await expect(readdir(result)).resolves.toEqual([]);
      });
    });
  });
});

describe('findDeadRunRoots', () => {
  describe('Given a run root and a directory with another name', () => {
    describe('When no process has the pid', () => {
      it('Then only the run root is dead', async () => {
        // Arrange
        const root = await makeRoot('tsgit-run-7-aaaaaa');
        await makeRoot('tsgit-gc-dup-aaaaaa');
        const sut = findDeadRunRoots;

        // Act
        const result = await sut(base, { isAlive: dead });

        // Assert
        expect(result).toEqual([root]);
      });
    });

    describe('When the process of the run root is alive', () => {
      it('Then nothing is dead', async () => {
        // Arrange
        await makeRoot('tsgit-run-7-aaaaaa');
        const asked: number[] = [];
        const sut = findDeadRunRoots;

        // Act
        const result = await sut(base, {
          isAlive: (pid) => {
            asked.push(pid);
            return alive();
          },
        });

        // Assert
        expect(result).toEqual([]);
        expect(asked).toEqual([7]);
      });
    });

    describe('When the root belongs to another account', () => {
      it('Then nothing is dead', async () => {
        // Arrange
        const root = await makeRoot('tsgit-run-7-aaaaaa');
        const { uid } = await lstat(root);
        const sut = findDeadRunRoots;

        // Act
        const result = await sut(base, { isAlive: dead, ownUid: uid + 1 });

        // Assert
        expect(result).toEqual([]);
      });
    });

    describe('When this process runs under another account than the root', () => {
      it.skipIf(ON_WINDOWS)('Then nothing is dead', async () => {
        // Arrange
        const root = await makeRoot('tsgit-run-7-aaaaaa');
        const { uid } = await lstat(root);
        vi.spyOn(process, 'getuid').mockReturnValue(uid + 1);
        const sut = findDeadRunRoots;

        // Act
        const result = await sut(base, { isAlive: dead });

        // Assert
        expect(result).toEqual([]);
      });
    });

    describe('When the owner of the run root cannot be read', () => {
      it.skipIf(CANNOT_BE_REFUSED)('Then the refusal is reported', async () => {
        // Arrange
        const root = await makeRoot('tsgit-run-7-aaaaaa');
        await chmod(base, 0o600);
        const sut = findDeadRunRoots;

        // Act
        const caught = await rejectionOf(sut(base, { isAlive: dead }));

        // Assert
        expect(caught).toMatchObject({ code: 'EACCES', path: root });
      });
    });

    describe('When another run sweeps the root before its owner is read', () => {
      it('Then the root is skipped without an error', async () => {
        // Arrange
        const root = await makeRoot('tsgit-run-7-aaaaaa');
        const sut = findDeadRunRoots;

        // Act
        const result = await sut(base, {
          isAlive: () => {
            rmSync(root, { recursive: true });
            return false;
          },
        });

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given a root named after the running process and one after a number no pid can be', () => {
    describe('When the default liveness check answers', () => {
      it('Then nothing is dead', async () => {
        // Arrange
        await makeRoot(`tsgit-run-${process.pid}-aaaaaa`);
        await makeRoot('tsgit-run-2147483648-aaaaaa');
        const sut = findDeadRunRoots;

        // Act
        const result = await sut(base);

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given a regular file with the name of a run root', () => {
    describe('When no process has the pid', () => {
      it('Then nothing is dead', async () => {
        // Arrange
        await writeFile(path.join(base, 'tsgit-run-7-aaaaaa'), 'a file');
        const sut = findDeadRunRoots;

        // Act
        const result = await sut(base, { isAlive: dead });

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given a symlink with the name of a run root', () => {
    describe('When no process has the pid', () => {
      it.skipIf(ON_WINDOWS)('Then nothing is dead', async () => {
        // Arrange
        const target = await makeRoot('target');
        await symlink(target, path.join(base, 'tsgit-run-7-aaaaaa'), 'dir');
        const sut = findDeadRunRoots;

        // Act
        const result = await sut(base, { isAlive: dead });

        // Assert
        expect(result).toEqual([]);
      });
    });
  });
});

describe('removeRunRoot', () => {
  describe('Given a root holding a file', () => {
    describe('When removeRunRoot is called', () => {
      it('Then the root is gone', async () => {
        // Arrange
        const root = await makeRoot('root');
        const sut = removeRunRoot;

        // Act
        await sut(root);

        // Assert
        await expect(readdir(base)).resolves.toEqual([]);
      });
    });
  });

  describe('Given a root holding a non-empty directory without any permission', () => {
    describe('When removeRunRoot is called', () => {
      it.skipIf(ON_WINDOWS)('Then the root is gone', async () => {
        // Arrange
        const root = await makeRoot('root');
        await makeLockedDirectory(root);
        const sut = removeRunRoot;

        // Act
        await sut(root);

        // Assert
        await expect(readdir(base)).resolves.toEqual([]);
      });
    });
  });

  describe('Given a root holding a path longer than the system accepts', () => {
    describe('When removeRunRoot is called', () => {
      it.skipIf(ON_WINDOWS)('Then the root is gone', async () => {
        // Arrange
        const root = await makeRoot('root');
        makeLongPath(root);
        const sut = removeRunRoot;

        // Act
        await sut(root);

        // Assert
        await expect(readdir(base)).resolves.toEqual([]);
      });
    });
  });

  describe('Given a root that needs the second step and holds a symlink to an outside file', () => {
    describe('When removeRunRoot is called', () => {
      it.skipIf(ON_WINDOWS)('Then the outside file keeps its mode and its content', async () => {
        // Arrange
        const outside = path.join(base, 'outside.txt');
        await writeFile(outside, 'keep me');
        await chmod(outside, 0o400);
        const root = await makeRoot('root');
        await symlink(outside, path.join(root, 'link'));
        await makeLockedDirectory(root);
        const sut = removeRunRoot;

        // Act
        await sut(root);

        // Assert
        await expect(readdir(base)).resolves.toEqual(['outside.txt']);
        expect((await lstat(outside)).mode & 0o777).toBe(0o400);
        await expect(readFile(outside, 'utf8')).resolves.toBe('keep me');
      });
    });
  });

  describe('Given a root that needs the second step', () => {
    describe('When two removals of it run at once and one finishes first', () => {
      it.skipIf(ON_WINDOWS)('Then both succeed and the root is gone', async () => {
        // Arrange
        const root = await makeRoot('root');
        await makeLockedDirectory(root);
        makeLongPath(root);
        const race = await replaceTools({ chmod: RACING_CHMOD });
        vi.stubEnv('RACE_DIR', race);
        vi.stubEnv('ROOT_DIR', root);
        const sut = removeRunRoot;

        // Act
        const result = await Promise.all([rejectionOf(sut(root)), rejectionOf(sut(root))]);

        // Assert
        expect(result).toEqual([undefined, undefined]);
        expect((await readdir(race)).sort()).toEqual(['chmod', 'first', 'second']);
        await expect(readdir(base)).resolves.toEqual(['tools']);
      });
    });
  });

  describe('Given a root only the second step can remove and a chmod that fails', () => {
    describe('When removeRunRoot is called', () => {
      it.skipIf(ON_WINDOWS)('Then the root is gone and nothing is reported', async () => {
        // Arrange
        const root = await makeRoot('root');
        makeLongPath(root);
        await replaceTools({ chmod: FAILING_CHMOD });
        const sut = removeRunRoot;

        // Act
        const result = await rejectionOf(sut(root));

        // Assert
        expect(result).toBeUndefined();
        await expect(readdir(base)).resolves.toEqual(['tools']);
      });
    });
  });

  describe('Given a root that neither rm nor chmod can change', () => {
    describe('When removeRunRoot is called', () => {
      it.skipIf(CANNOT_BE_REFUSED)(
        'Then the error gives the reason of both tools and carries the first refusal as its cause',
        async () => {
          // Arrange
          const parent = await makeRoot('parent');
          const root = path.join(parent, 'root');
          await mkdir(root);
          await chmod(parent, 0o555);
          await replaceTools({ chmod: FAILING_CHMOD });
          const sut = removeRunRoot;

          // Act
          const caught = await rejectionOf(sut(root));

          // Assert
          const error = caught as Error;
          expect(error.message).toContain(`could not remove ${root}: `);
          expect(error.message).toContain(`Command failed: rm -rf ${root}`);
          expect(error.message).toContain('chmod refused');
          expect((error.cause as NodeJS.ErrnoException).code).toBe('EACCES');
        },
      );
    });
  });

  describe('Given a chmod that fails and an rm that succeeds without removing the root', () => {
    describe('When removeRunRoot is called', () => {
      it.skipIf(CANNOT_BE_REFUSED)(
        'Then the error gives the reason of chmod and carries the first refusal as its cause',
        async () => {
          // Arrange
          const root = await makeRoot('root');
          await makeLockedDirectory(root);
          await replaceTools({ chmod: FAILING_CHMOD, rm: IDLE_RM });
          const sut = removeRunRoot;

          // Act
          const caught = await rejectionOf(sut(root));

          // Assert
          expect(caught).toBeInstanceOf(Error);
          const error = caught as Error;
          expect(error.message).toContain(`could not remove ${root}: Command failed: chmod`);
          expect(error.message).toContain('chmod refused');
          expect((error.cause as NodeJS.ErrnoException).code).toBe('EACCES');
        },
      );
    });

    describe('When the directory of the root cannot be searched', () => {
      it.skipIf(CANNOT_BE_REFUSED)(
        'Then the error also says why the root could not be looked up',
        async () => {
          // Arrange
          const parent = await makeRoot('parent');
          const root = path.join(parent, 'root');
          await mkdir(root);
          await chmod(parent, 0);
          await replaceTools({ chmod: FAILING_CHMOD, rm: IDLE_RM });
          const sut = removeRunRoot;

          // Act
          const caught = await rejectionOf(sut(root));

          // Assert
          expect(caught).toBeInstanceOf(Error);
          const error = caught as Error;
          expect(error.message).toContain(`could not remove ${root}: EACCES`);
          expect(error.message).toContain(`lstat '${root}'`);
          expect(error.message).toContain('chmod refused');
          expect((error.cause as NodeJS.ErrnoException).code).toBe('EACCES');
        },
      );
    });
  });

  describe('Given a root in a directory that refuses any removal', () => {
    describe('When removeRunRoot is called', () => {
      it.skipIf(CANNOT_BE_REFUSED)(
        'Then the error names the root and carries the first refusal as its cause',
        async () => {
          // Arrange
          const parent = await makeRoot('parent');
          const root = path.join(parent, 'root');
          await mkdir(root);
          await chmod(parent, 0o555);
          const sut = removeRunRoot;

          // Act
          const caught = await rejectionOf(sut(root));

          // Assert
          const error = caught as Error;
          expect(error.message).toContain(`could not remove ${root}: Command failed: rm -rf`);
          expect((error.cause as NodeJS.ErrnoException).code).toBe('EACCES');
        },
      );
    });
  });
});

describe('sweepDeadRunRoots', () => {
  describe('Given two dead roots and the first one cannot be removed', () => {
    describe('When sweepDeadRunRoots runs', () => {
      it('Then it warns with the path and the reason, and still removes the second', async () => {
        // Arrange
        const roots = [await makeRoot('tsgit-run-7-aaaaaa'), await makeRoot('tsgit-run-8-bbbbbb')];
        const attempted: string[] = [];
        const warnings: string[] = [];
        const remove = async (root: string): Promise<void> => {
          attempted.push(root);
          if (attempted.length === 1) throw new Error('permission denied');
          await removeRunRoot(root);
        };
        const sut = sweepDeadRunRoots;

        // Act
        await sut(base, { isAlive: dead, remove, warn: (message) => warnings.push(message) });

        // Assert
        const [kept] = attempted;
        expect([...attempted].sort()).toEqual(roots);
        expect(warnings).toEqual([`[temp-root] could not sweep ${kept}: permission denied`]);
        await expect(readdir(base)).resolves.toEqual([path.basename(kept ?? '')]);
      });
    });
  });

  describe('Given a dead root and a live one', () => {
    describe('When sweepDeadRunRoots runs with its default removal', () => {
      it('Then only the live one remains and nothing is reported', async () => {
        // Arrange
        await makeRoot('tsgit-run-7-aaaaaa');
        await makeRoot('tsgit-run-8-bbbbbb');
        const warnings: string[] = [];
        const sut = sweepDeadRunRoots;

        // Act
        await sut(base, {
          isAlive: (pid) => pid === 8,
          warn: (message) => warnings.push(message),
        });

        // Assert
        await expect(readdir(base)).resolves.toEqual(['tsgit-run-8-bbbbbb']);
        expect(warnings).toEqual([]);
      });
    });
  });

  describe('Given a base directory that does not exist', () => {
    describe('When sweepDeadRunRoots runs', () => {
      it('Then it warns with the path and the reason instead of failing the run', async () => {
        // Arrange
        const missing = path.join(base, 'missing');
        const warnings: string[] = [];
        const sut = sweepDeadRunRoots;

        // Act
        await sut(missing, { warn: (message) => warnings.push(message) });

        // Assert
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain(`[temp-root] could not sweep ${missing}: ENOENT`);
      });
    });

    describe('When sweepDeadRunRoots runs with its default report', () => {
      it('Then one line on stderr gives the path and the reason', async () => {
        // Arrange
        const missing = path.join(base, 'missing');
        const reason = (await rejectionOf(readdir(missing))) as Error;
        const write = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
        const sut = sweepDeadRunRoots;

        // Act
        await sut(missing);

        // Assert
        expect(write.mock.calls).toEqual([
          [`[temp-root] could not sweep ${missing}: ${reason.message}\n`],
        ]);
      });
    });
  });
});

describe('redirectTempDir', () => {
  describe('Given an environment where only TMPDIR and an unrelated variable are set', () => {
    describe('When redirectTempDir switches it to a root', () => {
      it('Then the three temp variables name the root and the other one is untouched', () => {
        // Arrange
        const env: NodeJS.ProcessEnv = { TMPDIR: '/before', PATH: '/bin' };
        const sut = redirectTempDir;

        // Act
        sut('/root', env);

        // Assert
        expect(env).toEqual({ TMPDIR: '/root', TMP: '/root', TEMP: '/root', PATH: '/bin' });
      });
    });

    describe('When the returned function is called', () => {
      it('Then the set variable is back and the unset ones are deleted', () => {
        // Arrange
        const env: NodeJS.ProcessEnv = { TMPDIR: '/before', PATH: '/bin' };
        const sut = redirectTempDir;

        // Act
        sut('/root', env)();

        // Assert
        expect(env).toStrictEqual({ TMPDIR: '/before', PATH: '/bin' });
      });
    });
  });
});
