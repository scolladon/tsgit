# Plan — add, rm and mv refuse an index they cannot read

> Source: design doc `docs/design/add-unreadable-index-refusal.md` · Rulings R-1563, R-1564, R-1565, R-1566, R-1567, R-1568, R-1569, R-1570
> The code below was run in a throwaway copy against git 2.56.1 on macOS, before and after each source change. The red and green counts are what that run gave.

## Shape of the change

```
              index absent, or gone mid-read     any other fault at the read
today         no entries                         no entries for INVALID_INDEX_HEADER and INVALID_INDEX_ENTRY
after         no entries                         the reader's own error; index, objects, work tree and lock as before

mv today      no source? -> paths -> LOCK -> READ -> plan
mv after      no source? -> LOCK -> READ -> paths -> plan
```

| Part | Requirements | Source |
|---|---|---|
| 1. `add` | 1, 2, 3, 4 for `add` | add.ts, one comment in read-gitattributes.ts |
| 2. `rm` and `mv` | 1, 2, 3, 4 for `rm` and `mv` | rm.ts, mv.ts |

- **Public surface: none.** No new exported type, function or error code. `NamedSources`, `namedSources` and `validatedSource` are module-private in mv.ts (internal). `UNREADABLE_INDEXES` is exported by a test fixture only. So no barrel, no exhaustiveness switch and no doc-coverage gate moves. The one surface file that can move is `reports/api.json`, by line numbers (Part 2).
- **Left to the documentation phase:** docs/known-divergences.md, docs/use/commands/add.md, rm.md and mv.md, docs/BACKLOG.md. No part edits them.
- **Not touched:** src/application/primitives/internal/read-gitignore.ts, src/application/primitives/read-index.ts and src/domain/git-index/index-parser.ts.

Two details differ from the wording of the design, with the same meaning:

- The wrong-trailer row replaces the last byte with its complement, not with `0xFF`. The index holds stat times, so its hash changes at each run and already ends in `0xFF` once in 256 runs; the row would then hold a valid index.
- The interop file opens tsgit with `openRepository`, not `createNodeContext`. The second does not read `core.bare`, so the "no work tree" rows would not refuse.

## Part 1 — add refuses an index it cannot read

### Context

- `src/application/commands/add.ts` — the source change.
  - `INDEX_MISSING_CODES` (`:139`-`:143`), a `Set` of `FILE_NOT_FOUND`, `INVALID_INDEX_HEADER`, `INVALID_INDEX_ENTRY`. Its only use is at `:2141`. It goes.
  - `readIndexOrEmpty(ctx: Context): Promise<{ readonly entries: ReadonlyArray<IndexEntry>; readonly indexMtime?: IndexMtime | undefined }>` (`:2130`). The signature stays. Callers, unchanged: `readExistingEntries` (`:2049`, used by `addLiteralOnly`, `addByPathspec`, `addAll`) and `renormalizeUnderLock` (`:1070`).
  - `TsgitError` stays imported. The lock is released by the `finally` of `dispatchPathspec` (`:286`), `addRenormalized` (`:1057`) and `addAll` (`:1831`), so nothing changes there.
- `src/application/primitives/internal/read-gitattributes.ts` — the comment at `:316` only. `INDEX_MISSING_CODES` (`:317`) and `readIndexAttributeBlobs` (`:340`) stay as they are: `add` builds this provider before it takes the lock, so a stricter reader would report the index before a held lock or a bad pathspec.
- `test/integration/unreadable-index-refusal-interop.test.ts` — new. Shapes, snapshot, `twins`, the four groups of rows, for `add`.
- `test/unit/application/commands/add-index-fixtures.ts` — gains `UNREADABLE_INDEXES`, shared with Part 2.
- `test/unit/application/commands/add.test.ts` — the test at `:1634` flips; the comments at `:2359` and below lose the name of the dropped constant. Helpers already there: `seedFreshRepo(workingTree)` (`:65`), `expectError(fn, code): Promise<TsgitError>` (`:96`).
- `test/unit/application/primitives/internal/read-gitattributes.test.ts` — two titles, `:858` and `:892`, end in "as add does", which stops being true. Titles only; bodies and expectations stay.

Read-only references: `snapshotFiles(ctx)` in test/unit/application/commands/fixtures.ts (every file of the work tree and git dir, base64 by path, for before/after equality); `runGit`, `runGitEnv`, `tryRunGitWithExit`, `GIT_AVAILABLE` in test/integration/interop-helpers.ts; `readIndex` in src/application/primitives/read-index.ts, which already gives no entries for an absent file, so a caller sees `FILE_NOT_FOUND` only when the file goes away between `exists` and `stat` or `read`.

What the reader throws (`.data`):

| Index | Data |
|---|---|
| under 20 bytes | `{ code: 'INVALID_INDEX_HEADER', reason: 'file is shorter than the hash trailer' }` |
| hash not matching, or all zeros (many-files, skip-hash) | `{ code: 'INVALID_INDEX_HEADER', reason: 'index trailer checksum mismatch' }` |
| version 4 | `{ code: 'INVALID_INDEX_HEADER', reason: 'unsupported version: 4' }` |
| sparse index | `INVALID_INDEX_ENTRY`, a mandatory extension that is not supported in this fixture |
| entry without a NUL | `{ code: 'INVALID_INDEX_ENTRY', offset: 12, reason: 'missing NUL terminator' }` |
| a directory | `PERMISSION_DENIED` |

Order of git, on an unreadable index: lock, then the pathspec faults (empty string, outside, beyond a link), then the index, then "did not match" and "ignored". `add` already has it once the catch is narrower.

- Conventions: `describe('Given …')` > `describe('When …')` > `it('Then …')`; AAA body with section comments; `sut` names the system under test and is never bound to a call result; error assertions check `.data`, never the class alone; one isolated test per guard condition.
- A `describe.each` table whose title is a Given or a When takes no explicit type argument (`describe.each<…>(…)`): the title audit does not see through it and `check:test-pyramid` then reports `when-missing`. Type the table in a constant.
- A test that builds its own node context disposes it. The interop file opens through `openRepository`, and its `onRepository` helper calls `repository.dispose()`, which closes the pack registry.
- Real git runs only through the interop helpers (scrubbed `GIT_*`, signing off). File names are dictionary words.
- No provenance reference (backlog id, ruling id, phase) in source or test, comments included. No suppression directive.
- Functions under 20 lines, early returns, no boolean parameter, no magic value, immutable data.
- Coverage is held to 100% and mutants to zero later: every branch has a test that fails without it.
- Commit on the part gate below, never on `npm run validate`. Never `--no-verify`. Stage only the files of this part.

### TDD steps

1. **RED — interop.** Create `test/integration/unreadable-index-refusal-interop.test.ts` with the content below, then run it. Expected: 83 tests, 59 red.

   | Rows | Count | Why red now |
   |---|---|---|
   | five damaged shapes × five `add` forms | 25 | `add` returns, so the refusal is `undefined`; the index is replaced |
   | five forms git reads × five `add` forms | 25 | the same; the snapshot of the index changed |
   | order: `nope`, `*.nope`, an ignored path, `--renormalize nope` | 4 | `PATHSPEC_NO_MATCH`, or a result with `ignored`, where git reports the index |
   | first half of an index × five `add` forms | 5 | `add` returns, index replaced |

   **GUARD** — the other 24 pass now and must still pass: 14 order rows (pathspec faults, no path, bad `core.autocrlf`, held lock, no work tree: these refusals come before the read), 5 directory rows (`PERMISSION_DENIED` was never tolerated), 5 rows with no index (the reader itself gives no entries).

```ts
/**
 * Cross-tool interop — a command that rewrites the index refuses an index it cannot read, instead
 * of taking it for an empty one: a damaged index is refused as git refuses it, an index form only
 * git reads is refused with the code `status` gives, and neither call leaves a trace.
 *
 * @proves
 *   surface:        add
 *   bucket:         cross-tool-interop
 *   unique:         an index that cannot be read is refused and kept, never replaced
 *   interopSurface: add
 */
import {
  cp,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm as removeTree,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { add } from '../../src/application/commands/add.js';
import { status } from '../../src/application/commands/status.js';
import { TsgitError } from '../../src/domain/index.js';
import { openRepository } from '../../src/index.node.js';
import type { Context } from '../../src/ports/context.js';
import { GIT_AVAILABLE, runGit, runGitEnv, tryRunGitWithExit } from './interop-helpers.js';

const PINNED_DATE = '@1700000000 +0000';
const GIT_REFUSAL = 128;
const TOO_SHORT = 'file is shorter than the hash trailer';
const CHECKSUM_MISMATCH = 'index trailer checksum mismatch';
const VERSION_OFFSET = 4;
const UNKNOWN_VERSION = 5;
const MAX_BYTE = 0xff;

type Files = Readonly<Record<string, string>>;
type Setup = (repo: string) => Promise<void>;
type Run = (ctx: Context) => Promise<unknown>;

/** One command, as git spells it and as the library is called. */
interface Operation {
  readonly args: ReadonlyArray<string>;
  readonly run: Run;
}

const TRACKED: Files = { 'd/x': 'x\n', 'e/z': 'z\n', t: 't\n', '.gitignore': '*.log\n' };
const UNTRACKED: Files = {
  'd/n': 'n\n',
  'x.log': 'l\n',
  '.git/info/attributes': 'd/n filter=mark\n',
};

const indexOf = (repo: string): string => path.join(repo, '.git', 'index');
const lockOf = (repo: string): string => path.join(repo, '.git', 'index.lock');
const markOf = (repo: string): string => path.join(repo, '.git', 'filter-ran');

const writeFiles = async (repo: string, files: Files): Promise<void> => {
  for (const [name, body] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(repo, name)), { recursive: true });
    await writeFile(path.join(repo, name), body);
  }
};

const commitAll = (repo: string): void => {
  runGit(['-C', repo, 'add', '-A']);
  runGit(['-C', repo, 'commit', '-qm', 'c'], {
    env: { ...runGitEnv(), GIT_AUTHOR_DATE: PINNED_DATE, GIT_COMMITTER_DATE: PINNED_DATE },
  });
};

/** Three tracked files, and beside them an untracked one whose clean filter leaves a mark. */
const seed: Setup = async (repo) => {
  runGit(['init', '-q', '-b', 'main', repo]);
  await writeFiles(repo, TRACKED);
  commitAll(repo);
  await writeFiles(repo, UNTRACKED);
  await symlink('e', path.join(repo, 'link'));
  runGit(['-C', repo, 'config', 'filter.mark.clean', 'echo run >> .git/filter-ran; cat']);
};

const withGit =
  (...commands: ReadonlyArray<ReadonlyArray<string>>): Setup =>
  async (repo) => {
    for (const command of commands) runGit(['-C', repo, ...command]);
  };

const withIndexBytes =
  (bytesFrom: (current: Buffer) => string | Uint8Array): Setup =>
  async (repo) =>
    writeFile(indexOf(repo), bytesFrom(await readFile(indexOf(repo))));

const patched = (current: Buffer, offset: number, bytes: ReadonlyArray<number>): Buffer => {
  const copy = Buffer.from(current);
  copy.set(bytes, offset);
  return copy;
};

const moveIndexAway: Setup = (repo) => rename(indexOf(repo), path.join(repo, '.git', 'moved'));
const holdLock: Setup = (repo) => writeFile(lockOf(repo), '');
const makeBare: Setup = withGit(['config', 'core.bare', 'true']);

const DAMAGED = [
  { shape: 'an empty file', setup: withIndexBytes(() => ''), reason: TOO_SHORT },
  { shape: 'a header cut short', setup: withIndexBytes(() => 'DIRC\0'), reason: TOO_SHORT },
  {
    shape: 'a bad signature',
    setup: withIndexBytes((current) => patched(current, 0, [...Buffer.from('XXXX')])),
    reason: CHECKSUM_MISMATCH,
  },
  {
    shape: 'an unknown version',
    setup: withIndexBytes((current) =>
      patched(current, VERSION_OFFSET, [0, 0, 0, UNKNOWN_VERSION]),
    ),
    reason: CHECKSUM_MISMATCH,
  },
  {
    shape: 'plain text',
    setup: withIndexBytes(() => 'not an index at all, only some text that is long enough\n'),
    reason: CHECKSUM_MISMATCH,
  },
];
const [EMPTY_FILE] = DAMAGED as [(typeof DAMAGED)[number]];

const FORMS_GIT_READS = [
  {
    shape: 'the many-files form',
    setup: withGit(['config', 'feature.manyFiles', 'true'], ['update-index', '--force-write']),
    code: 'INVALID_INDEX_HEADER',
  },
  {
    shape: 'no trailer hash',
    setup: withGit(['config', 'index.skipHash', 'true'], ['update-index', '--force-write']),
    code: 'INVALID_INDEX_HEADER',
  },
  {
    shape: 'version 4',
    setup: withGit(['update-index', '--index-version', '4']),
    code: 'INVALID_INDEX_HEADER',
  },
  {
    shape: 'a sparse index',
    setup: withGit(['sparse-checkout', 'set', '--cone', '--sparse-index', 'd']),
    code: 'INVALID_INDEX_ENTRY',
  },
  {
    // The complement always differs from the byte it replaces.
    shape: 'a wrong trailer hash',
    setup: withIndexBytes((current) =>
      patched(current, current.length - 1, [MAX_BYTE - (current.at(-1) as number)]),
    ),
    code: 'INVALID_INDEX_HEADER',
  },
];

const ADD_OPERATIONS: ReadonlyArray<Operation> = [
  { args: ['add', 'd/n'], run: (ctx) => add(ctx, ['d/n']) },
  { args: ['add', '-f', 'd/n'], run: (ctx) => add(ctx, ['d/n'], { force: true }) },
  { args: ['add', '-A'], run: (ctx) => add(ctx, [], { all: true }) },
  { args: ['add', 'd/*'], run: (ctx) => add(ctx, ['d/*']) },
  { args: ['add', '--renormalize', '.'], run: (ctx) => add(ctx, ['.'], { renormalize: true }) },
];

const OPERATIONS: ReadonlyArray<Operation> = [...ADD_OPERATIONS];

/** What each tool reports when a second fault stands beside the index. */
interface Verdict {
  readonly report: string;
  readonly refusal: Readonly<Record<string, unknown>>;
}

/** A second fault: the call that carries it, what else sets it up, and the refusal that wins. */
interface SecondFault extends Operation {
  readonly fault: string;
  readonly setup?: Setup;
  readonly wins: Verdict;
  readonly exitCode?: number;
}

const INDEX: Verdict = {
  report: 'index file smaller than expected',
  refusal: { code: 'INVALID_INDEX_HEADER', reason: TOO_SHORT },
};
const LOCK: Verdict = {
  report: 'index.lock',
  refusal: { code: 'RESOURCE_LOCKED', resource: 'index' },
};
const OUTSIDE: Verdict = {
  report: "'../x' is outside repository",
  refusal: { code: 'PATHSPEC_OUTSIDE_REPO', path: '../x' },
};
const EMPTY_STRING: Verdict = {
  report: 'empty string is not a valid pathspec',
  refusal: { code: 'EMPTY_PATHSPEC' },
};
const BEYOND_LINK: Verdict = {
  report: "'link/z' is beyond a symbolic link",
  refusal: { code: 'PATHSPEC_BEYOND_SYMLINK', path: 'link/z' },
};
const NO_WORK_TREE: Verdict = {
  report: 'must be run in a work tree',
  refusal: { code: 'WORK_TREE_REQUIRED' },
};

const adding = (...paths: ReadonlyArray<string>): Operation => ({
  args: ['add', '--', ...paths],
  run: (ctx) => add(ctx, paths),
});
const renormalizing = (...paths: ReadonlyArray<string>): Operation => ({
  args: ['add', '--renormalize', '--', ...paths],
  run: (ctx) => add(ctx, paths, { renormalize: true }),
});
const ADDING_ALL: Operation = { args: ['add', '-A'], run: (ctx) => add(ctx, [], { all: true }) };

const ADD_FAULTS: ReadonlyArray<SecondFault> = [
  { fault: 'an empty string', ...adding(''), wins: EMPTY_STRING },
  { fault: 'a path outside', ...adding('../x'), wins: OUTSIDE },
  { fault: 'a path beyond a link', ...adding('link/z'), wins: BEYOND_LINK },
  {
    fault: 'no path',
    ...adding(),
    wins: { report: 'Nothing specified, nothing added.', refusal: { code: 'EMPTY_PATHSPEC' } },
    exitCode: 0,
  },
  { fault: 'an unmatched path', ...adding('nope'), wins: INDEX },
  { fault: 'an unmatched wildcard', ...adding('*.nope'), wins: INDEX },
  { fault: 'an ignored path', ...adding('x.log'), wins: INDEX },
  {
    fault: 'a bad core.autocrlf',
    ...adding('d/n'),
    setup: withGit(['config', 'core.autocrlf', 'nonsense']),
    wins: {
      report: "bad boolean config value 'nonsense' for 'core.autocrlf'",
      refusal: { code: 'CONFIG_BAD_BOOLEAN_VALUE', key: 'core.autocrlf', value: 'nonsense' },
    },
  },
  { fault: 'a held lock', ...adding('d/n'), setup: holdLock, wins: LOCK },
  { fault: 'a held lock and a path outside', ...adding('../x'), setup: holdLock, wins: LOCK },
  { fault: 'a held lock', ...ADDING_ALL, setup: holdLock, wins: LOCK },
  { fault: 'no work tree', ...adding('d/n'), setup: makeBare, wins: NO_WORK_TREE },
  { fault: 'no work tree', ...ADDING_ALL, setup: makeBare, wins: NO_WORK_TREE },
  { fault: 'an empty string', ...renormalizing(''), wins: EMPTY_STRING },
  { fault: 'a path outside', ...renormalizing('../x'), wins: OUTSIDE },
  { fault: 'a path beyond a link', ...renormalizing('link/z'), wins: BEYOND_LINK },
  { fault: 'an unmatched path', ...renormalizing('nope'), wins: INDEX },
  { fault: 'a held lock', ...renormalizing('.'), setup: holdLock, wins: LOCK },
];

const SECOND_FAULTS: ReadonlyArray<SecondFault> = [...ADD_FAULTS];

const looseObjectCount = async (repo: string): Promise<number> => {
  const objects = path.join(repo, '.git', 'objects');
  const fanoutDirs = (await readdir(objects)).filter((name) => /^[0-9a-f]{2}$/.test(name));
  const counts = await Promise.all(
    fanoutDirs.map(async (fanout) => (await readdir(path.join(objects, fanout))).length),
  );
  return counts.reduce((sum, count) => sum + count, 0);
};

/** The bytes of a file, or the reason it has none: absent and a directory are states to compare. */
const contentOf = (file: string): Promise<string> =>
  readFile(file).then(
    (bytes) => bytes.toString('hex'),
    (error: NodeJS.ErrnoException) => String(error.code),
  );

const workTreeOf = async (repo: string): Promise<ReadonlyArray<string>> =>
  (await readdir(repo, { recursive: true }))
    .filter((name) => name !== '.git' && !name.startsWith(`.git${path.sep}`))
    .sort();

const snapshotOf = async (repo: string) => ({
  index: await contentOf(indexOf(repo)),
  loose: await looseObjectCount(repo),
  workTree: await workTreeOf(repo),
  mark: await contentOf(markOf(repo)),
  lock: await contentOf(lockOf(repo)),
});

const onRepository = async (repo: string, run: Run): Promise<void> => {
  const repository = await openRepository({ cwd: repo });
  try {
    await run(repository.ctx);
  } finally {
    await repository.dispose();
  }
};

/** The data of the refusal, or `undefined` when the call returns. */
const refusalOf = async (repo: string, run: Run) => {
  try {
    await onRepository(repo, run);
    return undefined;
  } catch (error) {
    if (error instanceof TsgitError) return error.data;
    throw error;
  }
};

describe.skipIf(!GIT_AVAILABLE || process.platform === 'win32')(
  'commands over an index that cannot be read',
  () => {
    let root = '';
    let counter = 0;

    beforeAll(async () => {
      root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-unreadable-index-')));
      await seed(path.join(root, 'seed'));
    });

    afterAll(async () => {
      await removeTree(root, { recursive: true, force: true });
    });

    /** Two copies of the seed, each changed by every setup in turn. */
    const twins = async (...setups: ReadonlyArray<Setup>) => {
      counter += 1;
      const gitRepo = path.join(root, `git-${counter}`);
      const tsgitRepo = path.join(root, `tsgit-${counter}`);
      for (const repo of [gitRepo, tsgitRepo]) {
        await cp(path.join(root, 'seed'), repo, { recursive: true, verbatimSymlinks: true });
        for (const setup of setups) await setup(repo);
      }
      return { gitRepo, tsgitRepo };
    };

    describe.each(DAMAGED)('Given an index holding $shape', ({ setup, reason }) => {
      describe.each(OPERATIONS)('When git and tsgit run $args', ({ args, run }) => {
        it('Then both refuse at the read and leave no trace', async () => {
          // Arrange
          const { gitRepo, tsgitRepo } = await twins(setup);
          const before = [await snapshotOf(gitRepo), await snapshotOf(tsgitRepo)];
          const sut = run;

          // Act
          const gitRun = tryRunGitWithExit(['-C', gitRepo, ...args]);
          const refusal = await refusalOf(tsgitRepo, sut);

          // Assert
          expect(gitRun.exitCode).toBe(GIT_REFUSAL);
          expect(refusal).toEqual({ code: 'INVALID_INDEX_HEADER', reason });
          expect([await snapshotOf(gitRepo), await snapshotOf(tsgitRepo)]).toEqual(before);
        });
      });
    });

    describe.each(FORMS_GIT_READS)('Given an index holding $shape', ({ setup, code }) => {
      describe.each(OPERATIONS)('When git and tsgit run $args', ({ args, run }) => {
        it('Then git does the work, and tsgit refuses as status does and keeps the index', async () => {
          // Arrange
          const { gitRepo, tsgitRepo } = await twins(setup);
          const before = await snapshotOf(tsgitRepo);
          const sut = run;

          // Act
          const gitRun = tryRunGitWithExit(['-C', gitRepo, ...args]);
          const refusal = await refusalOf(tsgitRepo, sut);

          // Assert
          expect(gitRun.exitCode).toBe(0);
          expect(refusal?.code).toBe(code);
          expect(refusal).toEqual(await refusalOf(tsgitRepo, status));
          expect(await snapshotOf(tsgitRepo)).toEqual(before);
          expect(
            runGit(['-C', tsgitRepo, 'diff', '--no-ext-diff', '--cached', '--name-status', 'HEAD']),
          ).toBe('');
        });
      });
    });

    describe.each(SECOND_FAULTS)(
      'Given an empty index file and $fault',
      ({ args, run, setup, wins, exitCode }) => {
        describe(`When git and tsgit run ${JSON.stringify(args)}`, () => {
          it('Then both report the same fault and leave no trace', async () => {
            // Arrange
            const setups = setup === undefined ? [] : [setup];
            const { gitRepo, tsgitRepo } = await twins(EMPTY_FILE.setup, ...setups);
            const before = [await snapshotOf(gitRepo), await snapshotOf(tsgitRepo)];
            const sut = run;

            // Act
            const gitRun = tryRunGitWithExit(['-C', gitRepo, ...args]);
            const refusal = await refusalOf(tsgitRepo, sut);

            // Assert
            expect(gitRun.exitCode).toBe(exitCode ?? GIT_REFUSAL);
            expect(gitRun.stderr).toContain(wins.report);
            expect(refusal).toMatchObject(wins.refusal);
            expect([await snapshotOf(gitRepo), await snapshotOf(tsgitRepo)]).toEqual(before);
          });
        });
      },
    );

    describe('Given a directory where the index should be', () => {
      describe.each(OPERATIONS)('When git and tsgit run $args', ({ args, run }) => {
        it('Then both refuse and leave no trace', async () => {
          // Arrange
          const { gitRepo, tsgitRepo } = await twins(moveIndexAway, (repo) => mkdir(indexOf(repo)));
          const before = [await snapshotOf(gitRepo), await snapshotOf(tsgitRepo)];
          const sut = run;

          // Act
          const gitRun = tryRunGitWithExit(['-C', gitRepo, ...args]);
          const refusal = await refusalOf(tsgitRepo, sut);

          // Assert
          expect(gitRun.exitCode).toBe(GIT_REFUSAL);
          expect(refusal?.code).toBe('PERMISSION_DENIED');
          expect([await snapshotOf(gitRepo), await snapshotOf(tsgitRepo)]).toEqual(before);
        });
      });
    });

    describe('Given the first half of an index', () => {
      describe.each(OPERATIONS)('When tsgit runs $args', ({ run }) => {
        it('Then it refuses at the read and leaves no trace', async () => {
          // Arrange
          const { tsgitRepo } = await twins(
            withIndexBytes((current) => current.subarray(0, Math.floor(current.length / 2))),
          );
          const before = await snapshotOf(tsgitRepo);
          const sut = run;

          // Act
          const refusal = await refusalOf(tsgitRepo, sut);

          // Assert
          expect(refusal).toEqual({ code: 'INVALID_INDEX_HEADER', reason: CHECKSUM_MISMATCH });
          expect(await snapshotOf(tsgitRepo)).toEqual(before);
        });
      });
    });

    describe('Given no index', () => {
      describe.each(ADD_OPERATIONS)('When git and tsgit run $args', ({ args, run }) => {
        it('Then both stage the same entries and run the same filter', async () => {
          // Arrange
          const { gitRepo, tsgitRepo } = await twins(moveIndexAway);
          const traceOf = async (repo: string) => ({
            ...(await snapshotOf(repo)),
            index: runGit(['-C', repo, 'ls-files', '-s']),
          });
          const sut = run;

          // Act
          runGit(['-C', gitRepo, ...args]);
          await onRepository(tsgitRepo, sut);

          // Assert
          expect(await traceOf(tsgitRepo)).toEqual(await traceOf(gitRepo));
        });
      });
    });
  },
);
```

2. **RED — unit.** Add `UNREADABLE_INDEXES` to `test/unit/application/commands/add-index-fixtures.ts`:

```diff
--- a/test/unit/application/commands/add-index-fixtures.ts
+++ b/test/unit/application/commands/add-index-fixtures.ts
@@ -62,3 +62,33 @@
   const { entries } = await readIndex(ctx);
   return entries.map((entry) => `${entry.path}@${entry.flags.stage}:${entry.id}`);
 };
+
+/** An index whose checksum holds and whose single entry has no NUL after its path. */
+const writeUnterminatedEntry = async (ctx: Context): Promise<void> => {
+  const headerLength = 12;
+  const entryLength = 62;
+  const payload = new Uint8Array(headerLength + entryLength + 100);
+  const view = new DataView(payload.buffer);
+  view.setUint32(0, 0x44495243); // 'DIRC'
+  view.setUint32(4, 2); // version 2
+  view.setUint32(8, 1); // 1 entry
+  view.setUint32(headerLength + 24, 0o100644); // entry mode
+  view.setUint16(headerLength + 60, 5); // declared path length
+  payload.fill(0x78, headerLength + entryLength); // path bytes, no NUL
+  const checksum = await ctx.hash.hash(payload);
+  await ctx.fs.write(`${ctx.layout.gitDir}/index`, new Uint8Array([...payload, ...checksum]));
+};
+
+/** Index files the reader refuses, each with the data of its refusal. */
+export const UNREADABLE_INDEXES = [
+  {
+    fault: 'a wrong checksum',
+    corrupt: (ctx: Context) => ctx.fs.write(`${ctx.layout.gitDir}/index`, new Uint8Array(50)),
+    data: { code: 'INVALID_INDEX_HEADER', reason: 'index trailer checksum mismatch' },
+  },
+  {
+    fault: 'an entry without a NUL',
+    corrupt: writeUnterminatedEntry,
+    data: { code: 'INVALID_INDEX_ENTRY', offset: 12, reason: 'missing NUL terminator' },
+  },
+] as const;
```

   Then change `test/unit/application/commands/add.test.ts` as below. Expected: 255 tests, 8 red, one per fault and route (`Given an index holding … > When add takes …`). `expectError` fails because nothing is thrown: the three codes count as "no entries", so `add` returns and rewrites the index.

   **GUARD** — `Given an index file that goes away after the reader saw it` passes now, since `FILE_NOT_FOUND` is tolerated and stays so. It is the only test that fails if the `FILE_NOT_FOUND` arm of `readIndexOrEmpty` goes; keep it. `Given an index that may not be read` (`PERMISSION_DENIED`) also passes before and after.

```diff
--- a/test/unit/application/commands/add.test.ts
+++ b/test/unit/application/commands/add.test.ts
@@ -22,7 +22,12 @@
   type IndexEntry,
   STAGE0_FLAGS,
 } from '../../../../src/domain/git-index/index.js';
-import { pathspecNoMatch, permissionDenied, TsgitError } from '../../../../src/domain/index.js';
+import {
+  fileNotFound,
+  pathspecNoMatch,
+  permissionDenied,
+  TsgitError,
+} from '../../../../src/domain/index.js';
 import { FILE_MODE, type FileMode } from '../../../../src/domain/objects/index.js';
 import { type FilePath, ObjectId } from '../../../../src/domain/objects/object-id.js';
 import type {
@@ -37,7 +42,8 @@
 } from '../../support/executable-work-file.js';
 import { instrumentedContext, serializeIndexFixtureAsync } from '../primitives/fixtures.js';
 import { stubCommandRunner } from '../primitives/helpers/stub-command-runner.js';
-import { asBareContext, seedRepo } from './fixtures.js';
+import { UNREADABLE_INDEXES } from './add-index-fixtures.js';
+import { asBareContext, seedRepo, snapshotFiles } from './fixtures.js';

 const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
 const dec = (b: Uint8Array): string => new TextDecoder().decode(b);
@@ -104,6 +110,17 @@
   expect((caught as TsgitError).data.code).toBe(code);
   return caught as TsgitError;
 };
+
+const ADD_ROUTES: ReadonlyArray<{
+  readonly route: string;
+  readonly paths: ReadonlyArray<string>;
+  readonly options: AddOptions;
+}> = [
+  { route: 'a literal', paths: ['b.txt'], options: {} },
+  { route: 'a wildcard', paths: ['*.txt'], options: {} },
+  { route: 'all', paths: [], options: { all: true } },
+  { route: 'renormalize', paths: ['.'], options: { renormalize: true } },
+];

 describe('add', () => {
   describe('Given empty paths', () => {
@@ -1631,20 +1648,50 @@
     });
   });

-  describe('Given the index file is present but corrupted', () => {
-    describe('When add', () => {
-      it('Then the error propagates (no silent reset)', async () => {
-        // Arrange — corrupt the index so readIndex throws an INVALID_INDEX_HEADER /
-        // INVALID_INDEX_ENTRY. add() falls back to "no entries" only for these documented codes.
+  describe.each(UNREADABLE_INDEXES)('Given an index holding $fault', ({ corrupt, data }) => {
+    describe.each(ADD_ROUTES)('When add takes $route', ({ paths, options }) => {
+      it('Then it throws the fault and leaves every file as it was', async () => {
+        // Arrange
         const ctx = await seedFreshRepo({ 'a.txt': 'a' });
         await add(ctx, ['a.txt']);
-        // Replace index with garbage that still has the right size to reach the parser.
-        await ctx.fs.write(`${ctx.layout.gitDir}/index`, new Uint8Array(50));
-
-        // Act — should NOT throw because INVALID_INDEX_HEADER is treated as "no entries".
-        const result = await add(ctx, ['a.txt']);
-
-        // Assert — re-add succeeds with a.txt re-staged.
+        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
+        await corrupt(ctx);
+        const before = await snapshotFiles(ctx);
+        const sut = add;
+
+        // Act
+        const err = await expectError(() => sut(ctx, paths, options), data.code);
+
+        // Assert
+        expect(err.data).toEqual(data);
+        expect(await snapshotFiles(ctx)).toEqual(before);
+      });
+    });
+  });
+
+  describe('Given an index file that goes away after the reader saw it', () => {
+    describe('When add', () => {
+      it('Then it stages the path as into an absent index', async () => {
+        // Arrange
+        const ctx = await seedFreshRepo({ 'a.txt': 'a' });
+        const indexFile = `${ctx.layout.gitDir}/index`;
+        await ctx.fs.write(indexFile, new Uint8Array(32));
+        const racingCtx: Context = {
+          ...ctx,
+          fs: {
+            ...ctx.fs,
+            stat: async (path: string) => {
+              if (path === indexFile) throw fileNotFound(indexFile);
+              return ctx.fs.stat(path);
+            },
+          },
+        };
+        const sut = add;
+
+        // Act
+        const result = await sut(racingCtx, ['a.txt']);
+
+        // Assert
         expect(result.added).toEqual(['a.txt']);
       });
     });
```

   In the same file, `Given a readIndex failure with a non-missing error code` (`:2355`) keeps its body and changes its words: the title becomes `Given an index that may not be read`, the four comment lines under it become `// Arrange — the index is there and may not be read.`, and the comment above its `expectError` becomes `// Act + Assert`.

3. **GREEN.** In `src/application/commands/add.ts`, delete `INDEX_MISSING_CODES` and narrow the catch of `readIndexOrEmpty`:

```ts
  try {
    return await readIndex(ctx);
  } catch (err) {
    // The file went away after the reader saw it: no index yet. Any other fault propagates, or the
    // write that follows would replace an index this library could not read.
    if (err instanceof TsgitError && err.data.code === 'FILE_NOT_FOUND') {
      return { entries: [], indexMtime: undefined };
    }
    throw err;
  }
```

   Expected: 83 and 255 green.

4. **REFACTOR.** Words only, no behaviour.
   - `src/application/primitives/internal/read-gitattributes.ts:316`:

```ts
/**
 * An index that is absent or cannot be read gives no rules: `add` builds this provider before it
 * takes the lock, and its own read refuses later.
 */
```

   - `test/unit/application/primitives/internal/read-gitattributes.test.ts`: `:858` becomes `Then it tolerates the index as empty`, `:892` becomes `Then it tolerates the garbage index as empty`.
   - `grep -n INDEX_MISSING_CODES src/application/commands/add.ts test/unit/application/commands/add.test.ts` gives nothing.

### Gate

```bash
npx vitest run test/integration/unreadable-index-refusal-interop.test.ts test/unit/application/commands/add.test.ts test/unit/application/primitives/internal/read-gitattributes.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/add.ts src/application/primitives/internal/read-gitattributes.ts test/integration/unreadable-index-refusal-interop.test.ts test/unit/application/commands/add.test.ts test/unit/application/commands/add-index-fixtures.ts test/unit/application/primitives/internal/read-gitattributes.test.ts && npm run check:spelling
```

`check:types` and `check:spelling` go through wireit and can answer from a stale cache. The bare forms are `npx tsc --noEmit -p tsconfig.json` and `npx cspell --no-progress <files>`.

### Commit

`fix(add)!: refuse an index it cannot read instead of replacing it`

## Part 2 — rm and mv refuse an index they cannot read, and mv checks its paths after the read

### Context

- `src/application/commands/rm.ts` — `isIndexMissingCode(code: string): boolean` and its comment (`:88`-`:92`) go. Its only use is the catch in `rm` (`:121`-`:129`). `resolveCommandPathspec` stays before the lock (`:118`): git's `rm` reports a path outside the repository before a held lock.
- `src/application/commands/mv.ts` — line numbers as of this plan:
  - `isIndexMissingCode` and its comment (`:77`-`:82`) go. Only use: `readIndexForMove(ctx: Context): Promise<IndexAsRead>` (`:362`), at `:364`.
  - `mv` (`:158`): `parseRequest` (`:166`) moves below `readIndexForMove` (`:169`), inside the `try`.
  - `parseRequest(sources: ReadonlyArray<string>, destination: string): MvRequest` (`:185`) becomes `parseRequest([first, ...rest]: NamedSources, destination: string): MvRequest` and loses its empty check.
  - Stay as they are: `MvRequest` (`:178`), `assertNoOverlappingSources`, `stripTrailingSlash` (`:775`), and the imports `emptyPathspec`, `wellFormed`, `validatePath`, `TsgitError`.
- `test/integration/unreadable-index-refusal-interop.test.ts` — created by Part 1; gains the `rm` and `mv` rows. `OPERATIONS` and `SECOND_FAULTS` drive the groups, so a new list there reaches the damaged, readable-by-git, directory and half-index groups at once.
- `test/unit/application/commands/rm.test.ts` — `:551` and `:570` flip into one table. Local helpers already there: `seedAndStage(workingTree)`, `expectError`.
- `test/unit/application/commands/mv.test.ts` — `:998` and `:1014` flip into one table; two lock tests are added after `:962`. Local helpers: `seedAndStage` (`:26`), `expectError` (`:54`).
- `reports/api.json` — generated. Run `npm run docs:json` last, and commit the file only if it changed (line numbers and typedoc ids move; no symbol should).

Read-only references: `UNREADABLE_INDEXES` in test/unit/application/commands/add-index-fixtures.ts (Part 1), rows of `{ fault, corrupt(ctx), data }`; `snapshotFiles(ctx)` in test/unit/application/commands/fixtures.ts.

Order of git, on an unreadable index:

```
rm    no path, empty string, outside  ->  lock  ->  INDEX  ->  unmatched, beyond a link, directory without -r
mv    no source (usage, exit 129)     ->  lock  ->  INDEX  ->  everything else, "outside" and overlap included
```

`rm --cached` has no "no work tree" row: git accepts it in a bare repository, tsgit does not, and that is not about the index.

- Conventions: `describe('Given …')` > `describe('When …')` > `it('Then …')`; AAA body with section comments; `sut` names the system under test and is never bound to a call result; error assertions check `.data`, never the class alone; one isolated test per guard condition.
- A `describe.each` table whose title is a Given or a When takes no explicit type argument (`describe.each<…>(…)`): the title audit does not see through it and `check:test-pyramid` then reports `when-missing`. Type the table in a constant.
- A test that builds its own node context disposes it. The interop file opens through `openRepository`, and its `onRepository` helper calls `repository.dispose()`, which closes the pack registry.
- Real git runs only through the interop helpers (scrubbed `GIT_*`, signing off). File names are dictionary words.
- No provenance reference (backlog id, ruling id, phase) in source or test, comments included. No suppression directive.
- Functions under 20 lines, early returns, no boolean parameter, no magic value, immutable data.
- Coverage is held to 100% and mutants to zero later: every branch has a test that fails without it.
- Commit on the part gate below, never on `npm run validate`. Never `--no-verify`. Stage only the files of this part.

### TDD steps

1. **RED — interop.** Apply the change below to `test/integration/unreadable-index-refusal-interop.test.ts`. Expected: 186 tests, 86 red.

   | Rows | `rm` | `mv` | Why red now |
   |---|---|---|---|
   | ten shapes × each form | 20 | 40 | `PATHSPEC_NO_MATCH`, `MV_SOURCE_NOT_TRACKED`; `mv` with `skipErrors` returns |
   | order, where the index wins | 3 | 15 | the refusal of the second fault, or a result with `skipped` |
   | order, a held lock and a source outside | – | 1 | `PATHSPEC_OUTSIDE_REPO` where git reports the lock |
   | a readable index, a held lock, a source outside | – | 1 | the same |
   | first half of an index × each form | 2 | 4 | as the first row |

   **GUARD** — the 83 rows of Part 1, and 17 new ones: `rm` with no path, an empty string, a path outside, a held lock, a held lock and a path outside, no work tree (all before the read already); `mv` behind a held lock, with no work tree, and with no source behind a held lock (the check stays before the lock); the directory × each form; no index × `rm` and `mv` (both take the path for an untracked one).

```diff
--- a/test/integration/unreadable-index-refusal-interop.test.ts
+++ b/test/integration/unreadable-index-refusal-interop.test.ts
@@ -4,10 +4,10 @@
  * git reads is refused with the code `status` gives, and neither call leaves a trace.
  *
  * @proves
- *   surface:        add
+ *   surface:        add, rm, mv
  *   bucket:         cross-tool-interop
  *   unique:         an index that cannot be read is refused and kept, never replaced
- *   interopSurface: add
+ *   interopSurface: add, rm, mv
  */
 import {
   cp,
@@ -25,6 +25,8 @@
 import * as path from 'node:path';
 import { afterAll, beforeAll, describe, expect, it } from 'vitest';
 import { add } from '../../src/application/commands/add.js';
+import { mv } from '../../src/application/commands/mv.js';
+import { rm } from '../../src/application/commands/rm.js';
 import { status } from '../../src/application/commands/status.js';
 import { TsgitError } from '../../src/domain/index.js';
 import { openRepository } from '../../src/index.node.js';
@@ -33,6 +35,7 @@

 const PINNED_DATE = '@1700000000 +0000';
 const GIT_REFUSAL = 128;
+const GIT_USAGE = 129;
 const TOO_SHORT = 'file is shorter than the hash trailer';
 const CHECKSUM_MISMATCH = 'index trailer checksum mismatch';
 const VERSION_OFFSET = 4;
@@ -167,7 +170,26 @@
   { args: ['add', '--renormalize', '.'], run: (ctx) => add(ctx, ['.'], { renormalize: true }) },
 ];

-const OPERATIONS: ReadonlyArray<Operation> = [...ADD_OPERATIONS];
+const RM_OPERATIONS: ReadonlyArray<Operation> = [
+  { args: ['rm', 't'], run: (ctx) => rm(ctx, ['t']) },
+  { args: ['rm', '--cached', 't'], run: (ctx) => rm(ctx, ['t'], { cached: true }) },
+];
+
+const MV_OPERATIONS: ReadonlyArray<Operation> = [
+  { args: ['mv', 't', 'u'], run: (ctx) => mv(ctx, ['t'], 'u') },
+  { args: ['mv', '-n', 't', 'u'], run: (ctx) => mv(ctx, ['t'], 'u', { dryRun: true }) },
+  { args: ['mv', '-k', 't', 'u'], run: (ctx) => mv(ctx, ['t'], 'u', { skipErrors: true }) },
+  {
+    args: ['mv', '-n', '-k', 't', 'u'],
+    run: (ctx) => mv(ctx, ['t'], 'u', { dryRun: true, skipErrors: true }),
+  },
+];
+
+const OPERATIONS: ReadonlyArray<Operation> = [
+  ...ADD_OPERATIONS,
+  ...RM_OPERATIONS,
+  ...MV_OPERATIONS,
+];

 /** What each tool reports when a second fault stands beside the index. */
 interface Verdict {
@@ -252,7 +274,83 @@
   { fault: 'a held lock', ...renormalizing('.'), setup: holdLock, wins: LOCK },
 ];

-const SECOND_FAULTS: ReadonlyArray<SecondFault> = [...ADD_FAULTS];
+const removing = (...paths: ReadonlyArray<string>): Operation => ({
+  args: ['rm', '--', ...paths],
+  run: (ctx) => rm(ctx, paths),
+});
+
+const RM_FAULTS: ReadonlyArray<SecondFault> = [
+  {
+    fault: 'no path',
+    ...removing(),
+    wins: { report: 'No pathspec was given', refusal: { code: 'EMPTY_PATHSPEC' } },
+  },
+  { fault: 'an empty string', ...removing(''), wins: EMPTY_STRING },
+  { fault: 'a path outside', ...removing('../x'), wins: OUTSIDE },
+  { fault: 'an unmatched path', ...removing('nope'), wins: INDEX },
+  { fault: 'a path beyond a link', ...removing('link/z'), wins: INDEX },
+  { fault: 'a directory without -r', ...removing('d'), wins: INDEX },
+  { fault: 'a held lock', ...removing('t'), setup: holdLock, wins: LOCK },
+  { fault: 'a held lock and a path outside', ...removing('../x'), setup: holdLock, wins: OUTSIDE },
+  { fault: 'no work tree', ...removing('t'), setup: makeBare, wins: NO_WORK_TREE },
+];
+
+const moving = (sources: ReadonlyArray<string>, destination: string): Operation => ({
+  args: ['mv', '--', ...sources, destination],
+  run: (ctx) => mv(ctx, sources, destination),
+});
+const movingOrSkipping = (sources: ReadonlyArray<string>, destination: string): Operation => ({
+  args: ['mv', '-k', '--', ...sources, destination],
+  run: (ctx) => mv(ctx, sources, destination, { skipErrors: true }),
+});
+
+const MV_FAULTS: ReadonlyArray<SecondFault> = [
+  { fault: 'a missing source', ...moving(['nope'], 'u'), wins: INDEX },
+  { fault: 'an untracked source', ...moving(['d/n'], 'u'), wins: INDEX },
+  { fault: 'a source beyond a link', ...moving(['link/z'], 'u'), wins: INDEX },
+  { fault: 'an existing destination', ...moving(['t'], 'e/z'), wins: INDEX },
+  { fault: 'a destination beyond a link', ...moving(['t'], 'link/u'), wins: INDEX },
+  { fault: 'a source moved to itself', ...moving(['t'], 't'), wins: INDEX },
+  { fault: 'several sources to a file', ...moving(['t', 'e/z'], 'u'), wins: INDEX },
+  { fault: 'a missing destination directory', ...moving(['t'], 'none/'), wins: INDEX },
+  { fault: 'a skipped missing source', ...movingOrSkipping(['nope'], 'u'), wins: INDEX },
+  { fault: 'a source outside', ...moving(['../x'], 'u'), wins: INDEX },
+  { fault: 'a destination outside', ...moving(['t'], '../u'), wins: INDEX },
+  { fault: 'an empty source', ...moving([''], 'u'), wins: INDEX },
+  { fault: 'an empty destination', ...moving(['t'], ''), wins: INDEX },
+  { fault: 'overlapping sources', ...moving(['d', 'd/x'], 'e'), wins: INDEX },
+  { fault: 'a source outside with -k', ...movingOrSkipping(['../x'], 'u'), wins: INDEX },
+  { fault: 'a held lock', ...moving(['t'], 'u'), setup: holdLock, wins: LOCK },
+  { fault: 'no work tree', ...moving(['t'], 'u'), setup: makeBare, wins: NO_WORK_TREE },
+  {
+    fault: 'a held lock and a source outside',
+    ...moving(['../x'], 'u'),
+    setup: holdLock,
+    wins: LOCK,
+  },
+  {
+    fault: 'a held lock and no source',
+    ...moving([], 'u'),
+    setup: holdLock,
+    wins: { report: 'usage: git mv', refusal: { code: 'EMPTY_PATHSPEC' } },
+    exitCode: GIT_USAGE,
+  },
+];
+
+const SECOND_FAULTS: ReadonlyArray<SecondFault> = [...ADD_FAULTS, ...RM_FAULTS, ...MV_FAULTS];
+
+const UNTRACKED_WITHOUT_INDEX = [
+  {
+    ...removing('t'),
+    report: "pathspec 't' did not match any files",
+    refusal: { code: 'PATHSPEC_NO_MATCH', pattern: 't' },
+  },
+  {
+    ...moving(['t'], 'u'),
+    report: 'not under version control, source=t, destination=u',
+    refusal: { code: 'MV_SOURCE_NOT_TRACKED', source: 't', destination: 'u' },
+  },
+];

 const looseObjectCount = async (repo: string): Promise<number> => {
   const objects = path.join(repo, '.git', 'objects');
@@ -439,7 +537,49 @@
       });
     });

+    describe('Given a readable index, a held lock and a source outside', () => {
+      describe('When git and tsgit mv it', () => {
+        it('Then both report the lock', async () => {
+          // Arrange
+          const { gitRepo, tsgitRepo } = await twins(holdLock);
+          const { args, run } = moving(['../x'], 'u');
+          const sut = run;
+
+          // Act
+          const gitRun = tryRunGitWithExit(['-C', gitRepo, ...args]);
+          const refusal = await refusalOf(tsgitRepo, sut);
+
+          // Assert
+          expect(gitRun.exitCode).toBe(GIT_REFUSAL);
+          expect(gitRun.stderr).toContain(LOCK.report);
+          expect(refusal).toMatchObject(LOCK.refusal);
+        });
+      });
+    });
+
     describe('Given no index', () => {
+      describe.each(UNTRACKED_WITHOUT_INDEX)(
+        'When git and tsgit run $args',
+        ({ args, run, report, refusal: expected }) => {
+          it('Then both take the path for an untracked one', async () => {
+            // Arrange
+            const { gitRepo, tsgitRepo } = await twins(moveIndexAway);
+            const before = [await snapshotOf(gitRepo), await snapshotOf(tsgitRepo)];
+            const sut = run;
+
+            // Act
+            const gitRun = tryRunGitWithExit(['-C', gitRepo, ...args]);
+            const refusal = await refusalOf(tsgitRepo, sut);
+
+            // Assert
+            expect(gitRun.exitCode).toBe(GIT_REFUSAL);
+            expect(gitRun.stderr).toContain(report);
+            expect(refusal).toMatchObject(expected);
+            expect([await snapshotOf(gitRepo), await snapshotOf(tsgitRepo)]).toEqual(before);
+          });
+        },
+      );
+
       describe.each(ADD_OPERATIONS)('When git and tsgit run $args', ({ args, run }) => {
         it('Then both stage the same entries and run the same filter', async () => {
           // Arrange
```

2. **RED — unit, `rm`.** Change `test/unit/application/commands/rm.test.ts` as below. Expected: 4 red (`Given an index holding … > When rm names …`): the code is `PATHSPEC_NO_MATCH`, since the unreadable index counts as empty. The race test (`FILE_NOT_FOUND`) and the `PERMISSION_DENIED` test are **GUARD**: only the comments and one title change; the race test is the one that fails if the `FILE_NOT_FOUND` arm goes.

```diff
--- a/test/unit/application/commands/rm.test.ts
+++ b/test/unit/application/commands/rm.test.ts
@@ -41,8 +41,8 @@
 import { withExecutableWorkFile } from '../../support/executable-work-file.js';
 import { serializeIndexFixtureAsync } from '../primitives/fixtures.js';
 import { indexExtensionsOf } from '../primitives/helpers/index-extensions.js';
-import { seedIndex, stagesOf } from './add-index-fixtures.js';
-import { asBareContext, seedRepo } from './fixtures.js';
+import { seedIndex, stagesOf, UNREADABLE_INDEXES } from './add-index-fixtures.js';
+import { asBareContext, seedRepo, snapshotFiles } from './fixtures.js';
 import {
   advanceSubmodule,
   embedRepository,
@@ -548,54 +548,26 @@
     });
   });

-  describe('Given a corrupt index (INVALID_INDEX_HEADER) and a glob', () => {
-    describe('When rm', () => {
-      it('Then the parse error is tolerated and the glob refuses as unmatched', async () => {
-        // Arrange — an index file shorter than the hash trailer makes readIndex
-        // throw INVALID_INDEX_HEADER. rm tolerates it via INDEX_MISSING_CODES.
-        const ctx = createMemoryContext();
-        await seedRepo(ctx, {});
-        await ctx.fs.write(`${ctx.layout.gitDir}/index`, new Uint8Array([1, 2, 3]));
-
-        // Act — the empty index leaves the glob unmatched; a surfaced parse error
-        // would carry another code.
-        const err = await expectError(() => rm(ctx, ['*.nope']), 'PATHSPEC_NO_MATCH');
-
-        // Assert — kills `'INVALID_INDEX_HEADER'` -> `''` in INDEX_MISSING_CODES.
-        expect(err.data).toEqual(pathspecNoMatch('*.nope').data);
-      });
-    });
-  });
-
-  describe('Given a corrupt index (INVALID_INDEX_ENTRY) and a glob', () => {
-    describe('When rm', () => {
-      it('Then the parse error is tolerated and the glob refuses as unmatched', async () => {
-        // Arrange — checksum-valid index whose single entry has no NUL terminator,
-        // so parseIndex throws INVALID_INDEX_ENTRY (reached only after the checksum
-        // passes).
-        const ctx = createMemoryContext();
-        await seedRepo(ctx, {});
-        const payload = new Uint8Array(12 + 62 + 100);
-        const view = new DataView(payload.buffer);
-        view.setUint32(0, 0x44495243); // 'DIRC'
-        view.setUint32(4, 2); // version 2
-        view.setUint32(8, 1); // 1 entry
-        view.setUint32(12 + 24, 0o100644); // entry mode
-        view.setUint16(12 + 60, 5); // declared path length
-        payload.fill(0x78, 12 + 62); // garbage path bytes, no NUL terminator
-        const checksum = await ctx.hash.hash(payload);
-        const indexBytes = new Uint8Array(payload.length + checksum.length);
-        indexBytes.set(payload, 0);
-        indexBytes.set(checksum, payload.length);
-        await ctx.fs.write(`${ctx.layout.gitDir}/index`, indexBytes);
-
-        // Act
-        const err = await expectError(() => rm(ctx, ['*.nope']), 'PATHSPEC_NO_MATCH');
-
-        // Assert — kills `'INVALID_INDEX_ENTRY'` -> `''` in INDEX_MISSING_CODES.
-        expect(err.data).toEqual(pathspecNoMatch('*.nope').data);
-      });
-    });
+  describe.each(UNREADABLE_INDEXES)('Given an index holding $fault', ({ corrupt, data }) => {
+    describe.each([{ paths: ['a.txt'] }, { paths: ['*.nope'] }])(
+      'When rm names $paths',
+      ({ paths }) => {
+        it('Then it throws the fault and leaves every file as it was', async () => {
+          // Arrange
+          const ctx = await seedAndStage({ 'a.txt': 'a' });
+          await corrupt(ctx);
+          const before = await snapshotFiles(ctx);
+          const sut = rm;
+
+          // Act
+          const err = await expectError(() => sut(ctx, paths), data.code);
+
+          // Assert
+          expect(err.data).toEqual(data);
+          expect(await snapshotFiles(ctx)).toEqual(before);
+        });
+      },
+    );
   });

   describe('Given readIndex stat racing to FILE_NOT_FOUND and a glob', () => {
@@ -622,16 +594,16 @@
         // Act
         const err = await expectError(() => rm(racingCtx, ['*.nope']), 'PATHSPEC_NO_MATCH');

-        // Assert — kills `'FILE_NOT_FOUND'` -> `''` in INDEX_MISSING_CODES.
+        // Assert
         expect(err.data).toEqual(pathspecNoMatch('*.nope').data);
       });
     });
   });

-  describe('Given a non-INDEX_MISSING readIndex error', () => {
+  describe('Given an index that may not be read', () => {
     describe('When rm', () => {
       it('Then the error propagates (not silently tolerated)', async () => {
-        // Arrange — make readIndex throw a code that is NOT in INDEX_MISSING_CODES.
+        // Arrange
         const ctx = createMemoryContext();
         await seedRepo(ctx, {});
         await ctx.fs.write(`${ctx.layout.gitDir}/index`, new Uint8Array(32));
@@ -649,10 +621,7 @@
           },
         };

-        // Act + Assert — kills the L52 ConditionalExpression mutants: a `true`
-        // mutant would swallow this, a `false` mutant would swallow nothing — and
-        // this branch must re-throw PERMISSION_DENIED specifically because it is
-        // not an INDEX_MISSING code.
+        // Act + Assert
         await expectError(() => rm(failingCtx, ['*.nope']), 'PERMISSION_DENIED');
       });
     });
```

3. **GREEN — `rm`.** In `src/application/commands/rm.ts`, delete `isIndexMissingCode` with its comment, and test the one code in the catch:

```ts
    const index = await readIndex(ctx).catch((err: unknown) => {
      if (err instanceof TsgitError && err.data.code === 'FILE_NOT_FOUND') {
```

   Expected: `rm.test.ts` green; the 25 `rm` rows of the interop file green, 61 `mv` rows still red.

4. **RED — unit, `mv`.** Change `test/unit/application/commands/mv.test.ts` as below. Expected: 11 red.
   - 10 rows of `Given an index holding … > When mv takes …`: `MV_SOURCE_NOT_TRACKED`, `PATHSPEC_OUTSIDE_REPO` or `MV_OVERLAPPING_SOURCES` where the index error is due; with `skipErrors` the call returns.
   - `Given a held lock and a source outside the repository`: `PATHSPEC_OUTSIDE_REPO`, since the paths are parsed before the lock.
   - **GUARD** — `Given a held lock and no source` passes now and must still: it pins that the empty check does not move with the rest. The race test and the `PERMISSION_DENIED` test pass too; only their comments and one title change.

```diff
--- a/test/unit/application/commands/mv.test.ts
+++ b/test/unit/application/commands/mv.test.ts
@@ -1,7 +1,7 @@
 import { describe, expect, it, vi } from 'vitest';
 import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
 import { add } from '../../../../src/application/commands/add.js';
-import { mv } from '../../../../src/application/commands/mv.js';
+import { type MvOptions, mv } from '../../../../src/application/commands/mv.js';
 import { indexEntryFromStat } from '../../../../src/application/primitives/internal/index-entry-from-stat.js';
 import { acquireIndexLock } from '../../../../src/application/primitives/internal/index-lock.js';
 import { readIndex } from '../../../../src/application/primitives/read-index.js';
@@ -18,7 +18,8 @@
 import { FILE_MODE } from '../../../../src/domain/objects/index.js';
 import type { Context } from '../../../../src/ports/context.js';
 import { serializeIndexFixtureAsync } from '../primitives/fixtures.js';
-import { asBareContext, seedRepo } from './fixtures.js';
+import { UNREADABLE_INDEXES } from './add-index-fixtures.js';
+import { asBareContext, seedRepo, snapshotFiles } from './fixtures.js';

 const MS_PER_SECOND = 1000;
 const STAGED_AT_MS = 1_700_000_000_000;
@@ -62,6 +63,18 @@
   expect((caught as TsgitError).data.code).toBe(code);
   return caught as TsgitError;
 };
+
+const MV_CALLS: ReadonlyArray<{
+  readonly call: string;
+  readonly sources: ReadonlyArray<string>;
+  readonly options: MvOptions;
+}> = [
+  { call: 'a file', sources: ['a.txt'], options: {} },
+  { call: 'a file with skipErrors', sources: ['a.txt'], options: { skipErrors: true } },
+  { call: 'a file with dryRun', sources: ['a.txt'], options: { dryRun: true } },
+  { call: 'a source outside the repository', sources: ['../x'], options: {} },
+  { call: 'two overlapping sources', sources: ['d', 'd/x.txt'], options: {} },
+];

 describe('mv', () => {
   describe('Given an empty source list', () => {
@@ -961,6 +974,42 @@
     });
   });

+  describe('Given a held lock and a source outside the repository', () => {
+    describe('When mv', () => {
+      it('Then the lock is reported and kept', async () => {
+        // Arrange
+        const ctx = await seedAndStage({ 'a.txt': 'a' });
+        await ctx.fs.writeExclusive(`${ctx.layout.gitDir}/index.lock`, new Uint8Array());
+        const before = await snapshotFiles(ctx);
+        const sut = mv;
+
+        // Act
+        const err = await expectError(() => sut(ctx, ['../x'], 'b.txt'), 'RESOURCE_LOCKED');
+
+        // Assert
+        expect(err.data).toMatchObject({ resource: 'index' });
+        expect(await snapshotFiles(ctx)).toEqual(before);
+      });
+    });
+  });
+
+  describe('Given a held lock and no source', () => {
+    describe('When mv', () => {
+      it('Then the empty source list is reported before the lock', async () => {
+        // Arrange
+        const ctx = await seedAndStage({ 'a.txt': 'a' });
+        await ctx.fs.writeExclusive(`${ctx.layout.gitDir}/index.lock`, new Uint8Array());
+        const sut = mv;
+
+        // Act
+        const err = await expectError(() => sut(ctx, [], 'b.txt'), 'EMPTY_PATHSPEC');
+
+        // Assert
+        expect(err.data).toEqual({ code: 'EMPTY_PATHSPEC' });
+      });
+    });
+  });
+
   describe('Given a successful mv', () => {
     describe('When it completes', () => {
       it('Then the index lock is released (a second mv is not RESOURCE_LOCKED)', async () => {
@@ -995,45 +1044,21 @@
     });
   });

-  describe('Given a corrupt index (INVALID_INDEX_HEADER)', () => {
-    describe('When mv', () => {
-      it('Then the parse error is tolerated and the source reads as untracked', async () => {
-        // Arrange — an index shorter than the hash trailer makes readIndex throw
-        // INVALID_INDEX_HEADER; readIndexMap tolerates it as an empty index.
-        const ctx = createMemoryContext();
-        await seedRepo(ctx, { workingTree: { 'a.txt': 'a' } });
-        await ctx.fs.write(`${ctx.layout.gitDir}/index`, new Uint8Array([1, 2, 3]));
-
-        // Act / Assert — empty index ⇒ 'a.txt' untracked ⇒ MV_SOURCE_NOT_TRACKED
-        // (re-throwing the parse error would surface INVALID_INDEX_HEADER instead).
-        await expectError(() => mv(ctx, ['a.txt'], 'b.txt'), 'MV_SOURCE_NOT_TRACKED');
-      });
-    });
-  });
-
-  describe('Given a corrupt index (INVALID_INDEX_ENTRY)', () => {
-    describe('When mv', () => {
-      it('Then the parse error is tolerated and the source reads as untracked', async () => {
-        // Arrange — checksum-valid index whose single entry has no NUL terminator,
-        // so parseIndex throws INVALID_INDEX_ENTRY (reached past the checksum).
-        const ctx = createMemoryContext();
-        await seedRepo(ctx, { workingTree: { 'a.txt': 'a' } });
-        const payload = new Uint8Array(12 + 62 + 100);
-        const view = new DataView(payload.buffer);
-        view.setUint32(0, 0x44495243); // 'DIRC'
-        view.setUint32(4, 2); // version 2
-        view.setUint32(8, 1); // 1 entry
-        view.setUint32(12 + 24, 0o100644); // entry mode
-        view.setUint16(12 + 60, 5); // declared path length
-        payload.fill(0x78, 12 + 62); // garbage path bytes, no NUL terminator
-        const checksum = await ctx.hash.hash(payload);
-        const indexBytes = new Uint8Array(payload.length + checksum.length);
-        indexBytes.set(payload, 0);
-        indexBytes.set(checksum, payload.length);
-        await ctx.fs.write(`${ctx.layout.gitDir}/index`, indexBytes);
-
-        // Act / Assert
-        await expectError(() => mv(ctx, ['a.txt'], 'b.txt'), 'MV_SOURCE_NOT_TRACKED');
+  describe.each(UNREADABLE_INDEXES)('Given an index holding $fault', ({ corrupt, data }) => {
+    describe.each(MV_CALLS)('When mv takes $call', ({ sources, options }) => {
+      it('Then it throws the fault and leaves every file as it was', async () => {
+        // Arrange
+        const ctx = await seedAndStage({ 'a.txt': 'a', 'd/x.txt': 'x' });
+        await corrupt(ctx);
+        const before = await snapshotFiles(ctx);
+        const sut = mv;
+
+        // Act
+        const err = await expectError(() => sut(ctx, sources, 'b.txt', options), data.code);
+
+        // Assert
+        expect(err.data).toEqual(data);
+        expect(await snapshotFiles(ctx)).toEqual(before);
       });
     });
   });
@@ -1042,8 +1067,7 @@
     describe('When mv', () => {
       it('Then the error is tolerated and the source reads as untracked', async () => {
         // Arrange — index exists (passes readIndex's exists() guard) but stat throws
-        // FILE_NOT_FOUND, simulating the file vanishing; readIndex propagates it and
-        // readIndexMap tolerates it as an empty index.
+        // FILE_NOT_FOUND, simulating the file vanishing between the two calls.
         const ctx = createMemoryContext();
         await seedRepo(ctx, { workingTree: { 'a.txt': 'a' } });
         const indexFile = `${ctx.layout.gitDir}/index`;
@@ -1065,11 +1089,10 @@
     });
   });

-  describe('Given a non-index-missing readIndex error', () => {
+  describe('Given an index that may not be read', () => {
     describe('When mv', () => {
       it('Then the error propagates (not silently tolerated)', async () => {
-        // Arrange — make readIndex throw a code that is NOT index-missing; readIndexMap
-        // must re-throw it rather than swallow it into an empty index.
+        // Arrange
         const ctx = createMemoryContext();
         await seedRepo(ctx, {});
         const indexFile = `${ctx.layout.gitDir}/index`;
```

5. **GREEN — `mv`, the read.** In `src/application/commands/mv.ts`, delete `isIndexMissingCode` with its comment, and in `readIndexForMove`:

```ts
    if (err instanceof TsgitError && err.data.code === 'FILE_NOT_FOUND') return NO_INDEX;
```

   Expected: 5 unit tests (outside and overlap × two faults, and the lock) and 8 interop rows still red. They are the order rows, and step 6 is for them.

6. **GREEN — `mv`, the order.** Parse the paths after the read; keep the empty check before the lock:

```ts
  requireWorkTree(ctx, 'mv');
  const named = namedSources(sources);
  const lock = await acquireIndexLock(ctx);
  try {
    const index = await readIndexForMove(ctx);
    const request = parseRequest(named, destination);
    const plan = await planUnderLock(ctx, index, request, opts);
```

```ts
type NamedSources = readonly [string, ...string[]];

const namedSources = ([first, ...rest]: ReadonlyArray<string>): NamedSources => {
  if (first === undefined) throw emptyPathspec();
  return [first, ...rest];
};

const validatedSource = (source: string): FilePath =>
  validatePath(stripTrailingSlash(wellFormed(source)));

const parseRequest = ([first, ...rest]: NamedSources, destination: string): MvRequest => {
  const firstSource = validatedSource(first);
  const validatedSources = [firstSource, ...rest.map(validatedSource)];
  assertNoOverlappingSources(validatedSources);
  const wellFormedDestination = wellFormed(destination);
  const destNoSlash = validatePath(stripTrailingSlash(wellFormedDestination));
  return {
    sources: validatedSources,
    firstSource,
    destination: wellFormedDestination,
    destNoSlash,
  };
};
```

   Expected: everything green. A refusal of `parseRequest` now happens with the lock held; the `finally` of `mv` releases it, and the unit snapshots prove it.

7. **REFACTOR.** `grep -rn "isIndexMissingCode\|INDEX_MISSING_CODES" src/application/commands/ test/unit/application/commands/` gives nothing. The two constants of that name left under src/application/primitives/internal/ stay. Then `npm run docs:json`, and stage `reports/api.json` only if `git status --short reports/api.json` lists it.

### Gate

```bash
npx vitest run test/integration/unreadable-index-refusal-interop.test.ts test/unit/application/commands/add.test.ts test/unit/application/commands/rm.test.ts test/unit/application/commands/mv.test.ts test/unit/application/commands/rm-raw-name.test.ts test/integration/rm-interop.test.ts test/integration/mv-interop.test.ts && npm run check:types && ./node_modules/.bin/biome check src/application/commands/rm.ts src/application/commands/mv.ts test/integration/unreadable-index-refusal-interop.test.ts test/unit/application/commands/rm.test.ts test/unit/application/commands/mv.test.ts && npm run check:spelling
```

`check:types` and `check:spelling` go through wireit and can answer from a stale cache. The bare forms are `npx tsc --noEmit -p tsconfig.json` and `npx cspell --no-progress <files>`. `biome check` prints two warnings on `rm.test.ts` about a repeated describe title (`Given a clean submodule named in the staged .gitmodules`); they are there before this part and do not fail it.

### Commit

`fix(mv)!: refuse an index that mv or rm cannot read, and check the paths of mv after the read`
