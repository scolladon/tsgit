# Plan — integration-temp-root-per-run

> Source: design doc `docs/design/integration-temp-root-per-run.md` · Rulings R-1571 to R-1580
> Every code block below was run in a throwaway copy of the repo on macOS with Node 22: tests green, no type error in these files, Biome, cspell, knip and the test-pyramid audit clean. The package.json edit was not run. Type a block as it stands; change it only if a gate refuses it, and say so in the report.

## Shape

```
Part 1  tooling/process-liveness.ts   <- moved out of fixture-prune.ts
Part 2  tooling/temp-run-root.ts      <- uses Part 1; nothing calls it yet
Part 3  tooling/vitest-temp-root.setup.ts + vitest.config.ts  <- the switch goes live
```

Three parts, not two: the file ceiling is 6 per part, and Parts 1 and 2 together touch 8.

## Rules shared by the three parts

- **Specifiers.** Every relative import of a new file ends in `.ts`. `fixture-prune.ts` and so `process-liveness.ts` are also loaded by `node --experimental-strip-types`, which does not rewrite `.js`. `tsconfig.json` has `allowImportingTsExtensions` and `verbatimModuleSyntax`, so a type needs `import type` or an inline `type`.
- **All new symbols are internal** to the tooling. No barrel, no API report, no doc page.
- **Gates a new tooling file trips.** `biome.json` lists tooling files one by one: an unlisted file is silently skipped by `biome check`, so Part 1 lists every new file of the run. `check:types` covers `tooling/**`. `check:test-pyramid` reads `tooling/test/unit` and `tooling/test/integration`, not `tooling/test/fixtures`.
- **Gates it does not trip.** knip, jscpd, dependency-cruiser and `audit-assert-tier` read `src/` only (`execFile('chmod')` raised no knip binary finding); ls-lint covers `src/` and `test/`; coverage counts `src/` only. `npm run check:spelling` does not read `tooling/`, but the CI linter spells every changed file: run `./node_modules/.bin/cspell --no-progress <touched-files>` as well.
- **Commit hook.** Husky runs lint-staged: `biome check --write`, then `vitest related --run --project unit` on staged `.ts` files. Give the commit a 600 s timeout. Never `--no-verify`.
- **Machine.** Another run shares it. Run single test files only.
- **Text.** No ruling, phase or backlog reference in source or tests. No ignore directive.

## Part 1 — Give the pid liveness check its own module

### Context

Files created or edited:

- `tooling/process-liveness.ts` (new): `ProcessLiveness`, `errorCode`, `isProcessAlive`.
- `tooling/test/unit/process-liveness.test.ts` (new): the `describe('isProcessAlive')` block of the pruning test, moved.
- `test/bench/support/fixture-prune.ts`: loses the three definitions, imports them.
- `tooling/test/unit/fixture-prune.test.ts`: loses the moved block and the `isProcessAlive` binding.
- `biome.json`: the `files.includes` array gets every new file of the run.

Current code in fixture-prune.ts: `export type ProcessLiveness = (pid: number) => boolean;` with its doc comment (lines 37-38), the private `const errorCode` (lines 66-69), and `export const isProcessAlive: ProcessLiveness` with its doc comment (lines 71-83). `errorCode` stays in use there (`listCandidates`, `isGone`, `pruneCandidate`), and Part 2 needs it too, so it moves and is exported: one copy instead of two.

Other importers of these names: none. gen-bench-fixture.ts imports only `pruneFixtureCache` and is what loads fixture-prune.ts under type stripping. No bench config loads fixture-prune.ts.

In the pruning test, `isProcessAlive` comes from a dynamic `await import(...)` that follows a file-wide `vi.mock('node:fs/promises')`. The moved block needs neither. `DEAD_PID` stays in the pruning test, which still uses it, and is declared again in the new file.

### TDD steps

**RED** — create tooling/test/unit/process-liveness.test.ts. It starts with this header, followed by the whole `describe('isProcessAlive', …)` block of the pruning test (its last top-level block, three `it` rows), copied character for character:

```ts
import { describe, expect, it, vi } from 'vitest';

import { isProcessAlive } from '../../process-liveness.ts';

// Above Linux's default pid_max (4 194 304) and far above macOS's, so no live
// process can own it.
const DEAD_PID = 4_194_305;
```

Expected failure: the import does not resolve, because `tooling/process-liveness.ts` does not exist; `isProcessAlive` lives in fixture-prune.ts.

**GREEN** — create tooling/process-liveness.ts with the three definitions of fixture-prune.ts, bodies and doc comments copied character for character, in this order. The only change is the new `export` on `errorCode`. No import is needed.

```ts
/** Answers whether a pid still belongs to a running process. */
export type ProcessLiveness = (pid: number) => boolean;

export const errorCode = (err: unknown): string | undefined => // body from lines 66-69

// doc comment from lines 71-75
export const isProcessAlive: ProcessLiveness = (pid) => // body from lines 76-83
```

**REFACTOR**

1. In fixture-prune.ts delete the three definitions with their doc comments, and add this import directly above the comment that starts with "`.ts`, not the sibling files'" (Biome orders it there):

```ts
import {
  errorCode,
  isProcessAlive,
  type ProcessLiveness,
} from '../../../tooling/process-liveness.ts';
```

2. In the pruning test delete the whole `describe('isProcessAlive', …)` block at the end of the file, and reduce the binding to `const { classifyCacheEntry, pruneFixtureCache } = await import(`. `vi` is still used there.
3. In biome.json, add a comma after `"tooling/test/fixtures/typescript-hooks/*.ts"` and append:

```json
      "tooling/process-liveness.ts",
      "tooling/test/unit/process-liveness.test.ts",
      "tooling/temp-run-root.ts",
      "tooling/test/unit/temp-run-root.test.ts",
      "tooling/vitest-temp-root.setup.ts",
      "tooling/test/integration/vitest-temp-root.test.ts",
      "tooling/test/fixtures/temp-root/*.ts"
```

**GUARD** — the remaining rows of the pruning test pass before and after: the behaviour does not change.

### Gate

```bash
npx vitest run tooling/test/unit/process-liveness.test.ts tooling/test/unit/fixture-prune.test.ts && npm run check:types && ./node_modules/.bin/biome check tooling/process-liveness.ts tooling/test/unit/process-liveness.test.ts test/bench/support/fixture-prune.ts tooling/test/unit/fixture-prune.test.ts biome.json && npm run check:spelling
```

Then prove that the type-stripping loader still accepts the module. The cache variable points at an empty directory, so nothing real is pruned:

```bash
XDG_CACHE_HOME="$(mktemp -d)" node --experimental-strip-types tooling/gen-bench-fixture.ts --prune
```

Expected: `nothing to prune under …`, exit 0.

### Commit

`chore(test): move the pid liveness check into its own tooling module`

## Part 2 — Create, find, remove and sweep run roots

### Context

Files created or edited:

- `tooling/temp-run-root.ts` (new)
- `tooling/test/unit/temp-run-root.test.ts` (new)
- `vitest.stryker.config.ts`: header comment only.

It uses `errorCode`, `isProcessAlive` and `ProcessLiveness` from tooling/process-liveness.ts (Part 1). biome.json already lists both new files.

Exports, all internal:

```ts
runRootPid(name: string): number | undefined
createRunRoot(base: string): Promise<string>
findDeadRunRoots(base: string, criteria?: DeadRootCriteria): Promise<readonly string[]>
removeRunRoot(root: string): Promise<void>
sweepDeadRunRoots(base: string, options?: SweepOptions): Promise<void>
redirectTempDir(root: string, env?: NodeJS.ProcessEnv): () => void
```

Facts the code rests on:

- Liveness is asked before the `lstat`. The "gone before its owner is read" row depends on that order: its injected `isAlive` deletes the directory.
- `fs.rm` on a directory of mode 0 gives `EACCES`. On a path past `PATH_MAX` it gives `ENAMETOOLONG`. `chmod -R u+rwX` then `rm -rf` removes both.
- `sweepDeadRunRoots` never throws. An unreadable base directory is also only a warning.
- `removeRunRoot` throws. On Windows it throws the `fs.rm` error as it is.

**How the rows clean up when they fail.** The mode-0 and `PATH_MAX` rows build trees that `fs.rm` cannot remove. Each row has its own `base`, and `afterEach` runs `chmod -R u+rwX` then `rm -rf` on it through `execFileSync`. That runs after a failed assertion too, and calls nothing from the module under test, so a broken `removeRunRoot` cannot leave a tree behind. The mode-555 parent row is covered the same way. Do not replace it with `fs.rm`, and do not move cleanup into a test body.

Platform skips: rows that need POSIX modes, long paths or symlinks skip on Windows. The row that needs a refused removal also skips for uid 0, which ignores modes.

### TDD steps

Five cycles. Each cycle adds the named `describe` blocks and their imports from the full test file below, sees them fail, then adds the named code from the full module below.

| Cycle | RED (describe blocks) | Expected failure | GREEN |
|---|---|---|---|
| 1 | `runRootPid`, `createRunRoot`, `redirectTempDir` | the import does not resolve: the module does not exist | the name pattern, `TEMP_VARIABLES`, the three functions, `restoreVariable` |
| 2 | `findDeadRunRoots` | `sut is not a function`: the module does not export it | `DeadRootCriteria`, `isOwnedBy`, `findDeadRunRoots` |
| 3 | `removeRunRoot`, row "a root holding a file" only | `sut is not a function` | `removeRunRoot` with the `fs.rm` call alone, no `catch` |
| 4 | the other four `removeRunRoot` rows | `fs.rm` alone rejects: `EACCES` for the mode-0 and symlink rows, `ENAMETOOLONG` for the long path, and a raw `EACCES … rmdir` message without `could not remove` for the refused root | the `catch`, `removeWithSystemTools`, `reasonOf` |
| 5 | `sweepDeadRunRoots` | `sut is not a function` | `SweepOptions`, `warnOnStderr`, `sweepDeadRunRoots` |

As uid 0, `fs.rm` removes a mode-0 directory, so those two rows of cycle 4 would pass early. Work as an ordinary user.

Full test file, tooling/test/unit/temp-run-root.test.ts:

```ts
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

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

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
        const locked = path.join(root, 'locked');
        await mkdir(locked);
        await writeFile(path.join(locked, 'f'), 'x');
        await chmod(locked, 0);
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
        const locked = path.join(root, 'locked');
        await mkdir(locked);
        await writeFile(path.join(locked, 'f'), 'x');
        await chmod(locked, 0);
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
          expect(error.message).toContain(`could not remove ${root}: `);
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
```

Full module, tooling/temp-run-root.ts:

```ts
/**
 * One temp root per Vitest process, named `tsgit-run-<pid>-<random>`. The pid is
 * what lets a later run recognise the root of a run that was killed before its
 * teardown, without ever touching the root of a run that is still alive.
 */
import { execFile } from 'node:child_process';
import { lstat, mkdtemp, readdir, rm } from 'node:fs/promises';
import * as path from 'node:path';
import { promisify } from 'node:util';

import { errorCode, isProcessAlive, type ProcessLiveness } from './process-liveness.ts';

const execFileAsync = promisify(execFile);

const RUN_ROOT_NAME = /^tsgit-run-(?<pid>[1-9]\d*)-[A-Za-z0-9]{6}$/;

// Windows reads TEMP then TMP, POSIX reads TMPDIR: setting all three needs no
// platform branch.
const TEMP_VARIABLES = ['TMPDIR', 'TMP', 'TEMP'] as const;

// Retries cover a file still open on Windows and a child still writing.
const RM_RETRIES = 10;
const RM_RETRY_DELAY_MS = 100;

export interface DeadRootCriteria {
  readonly isAlive?: ProcessLiveness;
  readonly ownUid?: number;
}

export interface SweepOptions extends DeadRootCriteria {
  readonly remove?: (root: string) => Promise<void>;
  readonly warn?: (message: string) => void;
}

const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

const warnOnStderr = (message: string): void => {
  process.stderr.write(`${message}\n`);
};

/** The pid a run root is named after, or `undefined` for any other name. */
export const runRootPid = (name: string): number | undefined => {
  const pid = RUN_ROOT_NAME.exec(name)?.groups?.pid;
  return pid === undefined ? undefined : Number(pid);
};

export const createRunRoot = (base: string): Promise<string> =>
  mkdtemp(path.join(base, `tsgit-run-${process.pid}-`));

/** An entry that disappears before the `lstat` was swept by another run. */
const isOwnedBy = async (target: string, uid: number | undefined): Promise<boolean> => {
  try {
    const stats = await lstat(target);
    return uid === undefined || stats.uid === uid;
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return false;
    throw err;
  }
};

/** `Dirent.isDirectory()` is false for a symlink, so a link is never a candidate. */
export const findDeadRunRoots = async (
  base: string,
  { isAlive = isProcessAlive, ownUid = process.getuid?.() }: DeadRootCriteria = {},
): Promise<readonly string[]> => {
  const dead: string[] = [];
  for (const entry of await readdir(base, { withFileTypes: true })) {
    const pid = runRootPid(entry.name);
    if (pid === undefined || !entry.isDirectory() || isAlive(pid)) continue;
    const target = path.join(base, entry.name);
    if (await isOwnedBy(target, ownUid)) dead.push(target);
  }
  return dead;
};

/**
 * `fs.rm` refuses a directory without owner permissions and a path longer than
 * PATH_MAX; the system tools remove both once the permissions are back.
 */
const removeWithSystemTools = async (root: string, firstError: unknown): Promise<void> => {
  try {
    await execFileAsync('chmod', ['-R', 'u+rwX', root]);
    await execFileAsync('rm', ['-rf', root]);
  } catch (err) {
    throw new Error(`could not remove ${root}: ${reasonOf(err)}`, { cause: firstError });
  }
};

export const removeRunRoot = async (root: string): Promise<void> => {
  try {
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: RM_RETRIES,
      retryDelay: RM_RETRY_DELAY_MS,
    });
  } catch (err) {
    if (process.platform === 'win32') throw err;
    await removeWithSystemTools(root, err);
  }
};

/** Never throws: a root left behind is retried by the next run, the tests are not. */
export const sweepDeadRunRoots = async (
  base: string,
  { remove = removeRunRoot, warn = warnOnStderr, ...criteria }: SweepOptions = {},
): Promise<void> => {
  const attempt = async (target: string, action: () => Promise<void>): Promise<void> => {
    try {
      await action();
    } catch (err) {
      warn(`[temp-root] could not sweep ${target}: ${reasonOf(err)}`);
    }
  };
  await attempt(base, async () => {
    for (const root of await findDeadRunRoots(base, criteria)) {
      await attempt(root, () => remove(root));
    }
  });
};

const restoreVariable = (env: NodeJS.ProcessEnv, name: string, value: string | undefined): void => {
  if (value === undefined) delete env[name];
  else env[name] = value;
};

/** Points every temp variable at `root`; the returned function puts them back. */
export const redirectTempDir = (
  root: string,
  env: NodeJS.ProcessEnv = process.env,
): (() => void) => {
  const previous = TEMP_VARIABLES.map((name) => [name, env[name]] as const);
  for (const name of TEMP_VARIABLES) env[name] = root;
  return () => {
    for (const [name, value] of previous) restoreVariable(env, name, value);
  };
};
```

**REFACTOR** — in vitest.stryker.config.ts, insert this paragraph above the line "Keep the settings below in sync". No setting changes:

```ts
// No `globalSetup`, so no temp run root (tooling/temp-run-root.ts): the unit
// suites leave little behind, which does not pay for changing the environment
// Stryker's workers inherit. A directory leaked by a mutation run stays in the
// system temp directory, outside the sweep.
//
```

### Gate

```bash
npx vitest run tooling/test/unit/temp-run-root.test.ts && npm run check:types && ./node_modules/.bin/biome check tooling/temp-run-root.ts tooling/test/unit/temp-run-root.test.ts vitest.stryker.config.ts && npm run check:spelling
```

### Commit

`chore(test): add the module that creates, finds and removes temp run roots`

## Part 3 — Give every Vitest run one temp root

### Context

Files created or edited:

- `tooling/vitest-temp-root.setup.ts` (new): the `globalSetup` default export, wiring only.
- `vitest.config.ts`: one line at the top of the root-level `test` object.
- `package.json`: wireit inputs.
- `tooling/test/integration/vitest-temp-root.test.ts` (new)
- `tooling/test/fixtures/temp-root/vitest.config.ts` (new): the config the test spawns.
- `tooling/test/fixtures/temp-root/leaves-a-directory.test.ts` (new): the only fixture test.

It uses the exports of tooling/temp-run-root.ts (Part 2). biome.json already lists the new files. The spawn pattern comes from tooling/test/integration/bench-warmup-throw.test.ts.

Facts:

- All five projects have `extends: true`, so they inherit a root-level `globalSetup`. Vitest 4.1.11 calls it once per selected project and once for the root project, all before any worker starts. `project.isRootProject()` keeps one call. `TestProject` is exported by vitest/node.
- **Fixture never collected.** The globs of vitest.config.ts and vitest.stryker.config.ts read tooling/test/unit and tooling/test/integration only. The gate checks it with `vitest list`.
- **Fixture modes.** One test file, three projects named `passing`, `failing` and `waiting`. The project name reaches the test as `TEMP_ROOT_FIXTURE_MODE`. The test writes the path it left into a file named after the mode in `TEMP_ROOT_REPORT_DIR`, outside the run root.
- **Own temp base.** Each integration row makes a sandbox and gives the spawned Vitest `TMPDIR`, `TMP` and `TEMP` inside it. A sweep under test therefore never reads the real temp directory.
- **Signals.** The test signals only `ChildProcess` handles it spawned, never a number read from a name. It spawns the entry file with `process.execPath`, so `child.pid` is the pid in the root name.
- **Orphan worker.** After the `SIGKILL` the test worker lives on with parent pid 1 and exits by itself after about 5 s (probed). The test does not signal it.
- Vitest leaves a transform directory of its own (21 random characters) beside the root after a kill. So the rows compare `tsgit-run-*` names and never expect an empty base.
- **Pyramid header.** `@proves` uses bucket `coverage-gap`. The audit reports `real-process` as misplaced in this directory.

### TDD steps

**RED** — create the two fixture files and the integration test.

tooling/test/fixtures/temp-root/vitest.config.ts:

```ts
import * as path from 'node:path';

import { defineConfig } from 'vitest/config';

const project = (name: string) => ({
  extends: true as const,
  test: { name, include: ['*.test.ts'], env: { TEMP_ROOT_FIXTURE_MODE: name } },
});

/** Spawned by `vitest-temp-root.test.ts`; no config of the repository collects it. */
export default defineConfig({
  test: {
    root: import.meta.dirname,
    globalSetup: [path.resolve(import.meta.dirname, '../../../vitest-temp-root.setup.ts')],
    projects: [project('passing'), project('failing'), project('waiting')],
  },
});
```

tooling/test/fixtures/temp-root/leaves-a-directory.test.ts:

```ts
import { mkdtemp, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { describe, expect, it } from 'vitest';

const MODE = process.env.TEMP_ROOT_FIXTURE_MODE ?? '';
const REPORT_DIR = process.env.TEMP_ROOT_REPORT_DIR ?? '';
// Long enough to be killed while waiting, short enough that the worker the kill
// orphans ends by itself.
const WAIT_MS = 5_000;

describe('Given a test that never removes its temp directory', () => {
  describe('When it runs', () => {
    it('Then it reports the directory it left, and fails only in the failing project', async () => {
      // Arrange
      const sut = mkdtemp;

      // Act
      const left = await sut(path.join(os.tmpdir(), 'tsgit-left-behind-'));
      await writeFile(path.join(REPORT_DIR, MODE), left);
      if (MODE === 'waiting') await sleep(WAIT_MS);

      // Assert
      expect(MODE).not.toBe('failing');
    });
  });
});
```

tooling/test/integration/vitest-temp-root.test.ts:

```ts
/**
 * @proves
 *   surface: vitestTempRoot.lifecycle
 *   bucket:  coverage-gap
 *   unique:  one temp root per vitest process, removed at the end of the run and swept by the next run after a SIGKILL; only spawned runs can observe it
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runRootPid } from '../../temp-run-root.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..', '..');
// The entry file, not `.bin/vitest`: the signal must reach the vitest process
// itself, whose pid names the root.
const VITEST_ENTRY = path.join(REPO_ROOT, 'node_modules', 'vitest', 'vitest.mjs');
const FIXTURE_CONFIG = path.join(
  REPO_ROOT,
  'tooling',
  'test',
  'fixtures',
  'temp-root',
  'vitest.config.ts',
);
// Above every pid_max in use, so no process can own it.
const DEAD_PID = 4_194_305;

const SPAWN_KILL_TIMEOUT_MS = 60_000;
const TEST_TIMEOUT_MS = 150_000;

type FixtureProject = 'passing' | 'failing' | 'waiting';

let sandbox: string;
let base: string;
let reports: string;
let children: ChildProcess[];

const track = (child: ChildProcess): ChildProcess => {
  children.push(child);
  return child;
};

const isRunning = (child: ChildProcess): boolean =>
  child.exitCode === null && child.signalCode === null;

const stop = async (child: ChildProcess): Promise<void> => {
  if (!isRunning(child)) return;
  const exited = once(child, 'exit');
  child.kill('SIGKILL');
  await exited;
};

beforeEach(async () => {
  sandbox = await mkdtemp(path.join(os.tmpdir(), 'tsgit-vitest-temp-root-'));
  base = path.join(sandbox, 'tmp');
  reports = path.join(sandbox, 'reports');
  children = [];
  await mkdir(base);
  await mkdir(reports);
});

afterEach(async () => {
  await Promise.all(children.map(stop));
  await rm(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const startVitest = (...projects: readonly FixtureProject[]): ChildProcess =>
  track(
    spawn(
      process.execPath,
      [
        VITEST_ENTRY,
        'run',
        '--config',
        FIXTURE_CONFIG,
        ...projects.flatMap((name) => ['--project', name]),
      ],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          TMPDIR: base,
          TMP: base,
          TEMP: base,
          TEMP_ROOT_REPORT_DIR: reports,
        },
        stdio: 'ignore',
        timeout: SPAWN_KILL_TIMEOUT_MS,
        killSignal: 'SIGKILL',
      },
    ),
  );

const runVitest = async (...projects: readonly FixtureProject[]): Promise<number | null> => {
  const [code] = await once(startVitest(...projects), 'exit');
  return code as number | null;
};

/** The directory the fixture test of `project` created and left behind. */
const leftBy = (project: FixtureProject): Promise<string> =>
  readFile(path.join(reports, project), 'utf8');

const rootOf = (left: string): string => path.basename(path.dirname(left));

// Vitest keeps a transform directory of its own next to the roots.
const runRoots = async (): Promise<readonly string[]> =>
  (await readdir(base)).filter((name) => name.startsWith('tsgit-run-'));

describe('the vitest temp root (integration)', () => {
  describe('Given this suite, running under the config of the repository', () => {
    describe('When a test asks for the temp directory', () => {
      it('Then it gets a run root', () => {
        // Arrange
        const sut = os.tmpdir;

        // Act
        const result = sut();

        // Assert
        expect(runRootPid(path.basename(result))).toBeGreaterThan(0);
      });
    });
  });

  describe('Given a run with a passing and a failing project that both leave a directory', () => {
    describe('When the run ends', () => {
      it(
        'Then both saw one same root, it is gone, and the exit code is that of the failure',
        async () => {
          // Arrange
          const sut = runVitest;

          // Act
          const code = await sut('passing', 'failing');

          // Assert
          const passing = await leftBy('passing');
          const failing = await leftBy('failing');
          expect(path.dirname(path.dirname(passing))).toBe(base);
          expect(rootOf(passing)).toMatch(/^tsgit-run-/);
          expect(rootOf(failing)).toBe(rootOf(passing));
          expect(await runRoots()).toEqual([]);
          expect(code).toBe(1);
        },
        TEST_TIMEOUT_MS,
      );
    });
  });

  describe('Given a run killed while its test waits', () => {
    describe('When the next run starts and ends', () => {
      it(
        'Then the root the kill left is gone too',
        async () => {
          // Arrange
          const killed = startVitest('waiting');
          const left = await vi.waitFor(
            async () => {
              const reported = await leftBy('waiting');
              expect(reported).not.toBe('');
              return reported;
            },
            { timeout: SPAWN_KILL_TIMEOUT_MS, interval: 50 },
          );
          await stop(killed);
          const rootsAfterKill = await runRoots();
          const sut = runVitest;

          // Act
          const code = await sut('passing');

          // Assert
          expect(killed.signalCode).toBe('SIGKILL');
          expect(rootsAfterKill).toEqual([rootOf(left)]);
          expect(runRootPid(rootOf(left))).toBe(killed.pid);
          expect(await runRoots()).toEqual([]);
          expect(code).toBe(0);
        },
        TEST_TIMEOUT_MS,
      );
    });
  });

  describe('Given the root of a live process and a symlink named like a dead root', () => {
    describe('When a run starts and ends', () => {
      it(
        'Then both remain, and so does the target of the symlink',
        async () => {
          // Arrange
          const live = track(spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']));
          await once(live, 'spawn');
          const liveRoot = `tsgit-run-${live.pid}-aaaaaa`;
          const link = `tsgit-run-${DEAD_PID}-bbbbbb`;
          const target = path.join(sandbox, 'target');
          await mkdir(path.join(base, liveRoot));
          await mkdir(target);
          await writeFile(path.join(target, 'keep.txt'), 'keep me');
          await symlink(target, path.join(base, link), 'dir');
          const sut = runVitest;

          // Act
          const code = await sut('passing');

          // Assert
          expect(code).toBe(0);
          expect([...(await runRoots())].sort()).toEqual([liveRoot, link].sort());
          expect(await readdir(target)).toEqual(['keep.txt']);
        },
        TEST_TIMEOUT_MS,
      );
    });
  });
});
```

Expected failures, all observed:

| Row | Failure |
|---|---|
| this suite under the config of the repository | `actual value must be number or bigint, received "undefined"`: `os.tmpdir()` is the system directory |
| passing and failing projects | `ENOENT … reports/passing`: the setup file named by the fixture config does not exist, so Vitest stops before the tests |
| killed run | `ENOENT … reports/waiting`, after the 60 s wait |
| live root and symlink | exit code 1 instead of 0, same cause |

**GREEN 1** — create tooling/vitest-temp-root.setup.ts. The three spawned rows pass:

```ts
/**
 * Vitest `globalSetup`: gives the process one temp root, so whatever a test
 * leaves under `os.tmpdir()` goes away with the run. Every project inherits this
 * file; only the root project acts, which is what makes it one root per process.
 */
import * as os from 'node:os';
import type { TestProject } from 'vitest/node';

import {
  createRunRoot,
  redirectTempDir,
  removeRunRoot,
  sweepDeadRunRoots,
} from './temp-run-root.ts';

export default async (project: TestProject): Promise<(() => Promise<void>) | undefined> => {
  if (!project.isRootProject()) return undefined;
  const base = os.tmpdir();
  await sweepDeadRunRoots(base);
  const root = await createRunRoot(base);
  const restoreEnv = redirectTempDir(root);
  return async () => {
    // Restored first: a failed removal must not leave it naming a half-removed root.
    restoreEnv();
    await removeRunRoot(root);
  };
};
```

**GREEN 2** — in vitest.config.ts, first line inside the root-level `test: {`. The first row passes:

```ts
    globalSetup: ['./tooling/vitest-temp-root.setup.ts'],
```

**REFACTOR** — in package.json, under `wireit`, add these three lines to `files` of `test`, `test:integration`, `test:posix-integration`, `test:win-integration` and `test:parity`, directly after `"vitest.config.ts",`. In `test`, `test:posix-integration`, `test:win-integration` and `test:parity` that entry is the last one: give it a comma and leave the new last line without one. `test:unit` and `test:coverage` already list `tooling/**/*.ts`.

```json
        "tooling/process-liveness.ts",
        "tooling/temp-run-root.ts",
        "tooling/vitest-temp-root.setup.ts"
```

### Gate

```bash
npx vitest run tooling/test/integration/vitest-temp-root.test.ts tooling/test/unit/temp-run-root.test.ts && npm run check:types && ./node_modules/.bin/biome check tooling/vitest-temp-root.setup.ts vitest.config.ts package.json tooling/test/integration/vitest-temp-root.test.ts tooling/test/fixtures/temp-root/vitest.config.ts tooling/test/fixtures/temp-root/leaves-a-directory.test.ts && npm run check:spelling
```

Then:

```bash
./node_modules/.bin/vitest list --filesOnly fixtures/temp-root
./node_modules/.bin/vitest list --filesOnly --config vitest.stryker.config.ts fixtures/temp-root
npm run check:test-pyramid
```

Expected: the first two print no file; the audit exits 0 and does not name the new test.

The commit hook runs the whole unit project here, because `vitest related` treats a staged `vitest.config.ts` as a change to everything. This is expected.

For the session, after the part: list `tsgit-run-*` under the temp directory once `npm run validate` ends. None may carry the pid of a dead process.

### Commit

`test: give each vitest run one temp root and sweep the roots of killed runs`
