/**
 * Cross-tool interop — lazy diff-config refusals. Builds twin repos with canonical git
 * (isolated env, signing off), seeds malformed diff-class keys (`diff.renames`, `diff.renamelimit`,
 * `diff.algorithm`, `diff.<driver>.*`, `status.renames`, `core.ignorecase`) and asserts each
 * verb refuses or proceeds exactly as git 2.56.1 does: same exit class, the same key
 * named first, and no refusal where git never reads the key's class.
 *
 * @proves
 *   surface:        diffConfigGate
 *   bucket:         cross-tool-interop
 *   unique:         each verb refuses a malformed diff key only where git reads that key's class
 *   interopSurface: log, show, whatchanged, diff, reflog, notes, revList, revParse, blame, grep, catFile, describe, status, stash, submodule, merge, pull, cherryPick, revert, rebase, rangeDiff, commit, add, mv, rm, reset, checkout, branch
 */
import { existsSync, realpathSync, writeFileSync } from 'node:fs';
import { appendFile, cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import {
  GIT_AVAILABLE,
  git,
  revParseStdout,
  runGitEnv,
  tryRunGitWithExit,
} from './interop-helpers.js';

const SETUP_TIMEOUT = 60_000;
const GIT_FATAL_EXIT = 128;
const REN = '[diff]\n\trenames = maybe\n';
const DRV = '[diff "foo"]\n\tbinary = maybe\n';
const IC = '[core]\n\tignorecase = maybe\n';
const IDENTITY = '[user]\n\tname = A U Thor\n\temail = author@example.com\n';
const REN_KEY = 'diff.renames';
const DRV_KEY = 'diff.foo.binary';
const IC_KEY = 'core.ignorecase';

let clock = 1_700_000_000;
const createdDirs: string[] = [];

const datedEnv = (): NodeJS.ProcessEnv => {
  clock += 60;
  return {
    ...runGitEnv(),
    GIT_AUTHOR_NAME: 'A U Thor',
    GIT_AUTHOR_EMAIL: 'author@example.com',
    GIT_AUTHOR_DATE: `${clock} +0000`,
    GIT_COMMITTER_NAME: 'A U Thor',
    GIT_COMMITTER_EMAIL: 'author@example.com',
    GIT_COMMITTER_DATE: `${clock} +0000`,
  };
};

const commitFile = async (dir: string, name: string, content: string): Promise<void> => {
  await writeFile(path.join(dir, name), content);
  git(dir, 'add', name);
  const result = tryRunGitWithExit(['commit', '-q', '-m', `add ${name}`], {
    env: { ...datedEnv(), GIT_DIR: path.join(dir, '.git'), GIT_WORK_TREE: dir },
  });
  expect(result.exitCode).toBe(0);
};

const buildFixture = async (slug: string): Promise<string> => {
  const dir = await mkdtemp(path.join(os.tmpdir(), `tsgit-ddc-${slug}-`));
  createdDirs.push(dir);
  git(dir, 'init', '-q', '-b', 'main');
  await commitFile(dir, 'a', '1\n2\n3\n');
  git(dir, 'checkout', '-q', '-b', 'side');
  await commitFile(dir, 'b', 'b\n');
  git(dir, 'checkout', '-q', 'main');
  await commitFile(dir, 'c', 'c\n');
  const env = { ...datedEnv(), GIT_DIR: path.join(dir, '.git'), GIT_WORK_TREE: dir };
  expect(tryRunGitWithExit(['tag', '-a', '-m', 'v1', 'v1'], { env }).exitCode).toBe(0);
  const origin = `${dir}-origin`;
  createdDirs.push(origin);
  git(dir, 'clone', '-q', '--bare', dir, origin);
  git(dir, 'remote', 'add', 'origin', origin);
  git(dir, 'fetch', '-q', 'origin');
  git(dir, 'branch', '-q', '--set-upstream-to=origin/main', 'main');
  return dir;
};

interface Twin {
  readonly theirs: string;
  readonly ours: string;
}

/** One fixture, copied so git and tsgit never see each other's writes. */
const twin = async (
  slug: string,
  fragment: string,
  prepare?: (dir: string) => void,
): Promise<Twin> => {
  const theirs = await buildFixture(slug);
  prepare?.(theirs);
  const ours = `${theirs}-ours`;
  createdDirs.push(ours);
  await cp(theirs, ours, { recursive: true });
  await appendFile(path.join(theirs, '.git', 'config'), fragment);
  await appendFile(path.join(ours, '.git', 'config'), fragment);
  return { theirs, ours };
};

const runTheirs = (dir: string, args: ReadonlyArray<string>) =>
  tryRunGitWithExit(['-C', dir, ...args], { env: datedEnv() });

const refusalOf = async (
  dir: string,
  run: (repo: Repository) => Promise<unknown>,
): Promise<Record<string, unknown> | undefined> => {
  const repo = await openRepository({ cwd: dir });
  try {
    await run(repo);
    return undefined;
  } catch (err) {
    return (err as { data: Record<string, unknown> }).data;
  } finally {
    await repo.dispose();
  }
};

interface Verb {
  readonly name: string;
  readonly args: ReadonlyArray<string>;
  readonly run: (repo: Repository) => Promise<unknown>;
}

const RANGE = {
  old: { base: 'main~1', tip: 'main' },
  new: { base: 'main~1', tip: 'side' },
};

const VERBS: ReadonlyArray<Verb> = [
  { name: 'log', args: ['log'], run: (r) => r.log() },
  { name: 'show', args: ['show'], run: (r) => r.show() },
  {
    name: 'whatchanged',
    args: ['whatchanged', '--i-still-use-this'],
    run: (r) => r.whatchanged(),
  },
  { name: 'range-diff', args: ['range-diff', 'main...side'], run: (r) => r.rangeDiff(RANGE) },
];

const RENAME_LIMIT_KEY = 'diff.renamelimit';
const IGNORE_SUBMODULES_KEY = 'diff.ignoresubmodules';
const ALGORITHM_KEY = 'diff.algorithm';
const RENAME_LIMIT = '[diff]\n\trenamelimit = abc\n';
const VALUELESS_RENAME_LIMIT = '[diff]\n\trenamelimit\n';
const BOGUS_IGNORE_SUBMODULES = '[diff]\n\tignoreSubmodules = bogus\n';
const VALUELESS_IGNORE_SUBMODULES = '[diff]\n\tignoreSubmodules\n';
/** git names no key when it dies on the value: `bad --ignore-submodules argument: bogus`. */
const IGNORE_SUBMODULES_DIE = 'bad --ignore-submodules argument: bogus';

/** label, fragment, the key tsgit names, its code, and what git's stderr carries. */
const RENAME_LIMIT_ROWS = [
  [
    'a bogus diff.renamelimit',
    RENAME_LIMIT,
    RENAME_LIMIT_KEY,
    'CONFIG_BAD_NUMERIC_VALUE',
    RENAME_LIMIT_KEY,
  ],
  [
    'a valueless diff.renamelimit',
    VALUELESS_RENAME_LIMIT,
    RENAME_LIMIT_KEY,
    'CONFIG_BAD_NUMERIC_VALUE',
    RENAME_LIMIT_KEY,
  ],
] as const;

const IGNORE_SUBMODULES_ROWS = [
  [
    'a bogus diff.ignoreSubmodules',
    BOGUS_IGNORE_SUBMODULES,
    IGNORE_SUBMODULES_KEY,
    'CONFIG_INVALID_ENUM_VALUE',
    IGNORE_SUBMODULES_DIE,
  ],
  [
    'a valueless diff.ignoreSubmodules',
    VALUELESS_IGNORE_SUBMODULES,
    IGNORE_SUBMODULES_KEY,
    'CONFIG_MISSING_VALUE',
    IGNORE_SUBMODULES_KEY,
  ],
] as const;

const ROWS = VERBS.flatMap((verb) =>
  (
    [
      ['diff.foo.binary', DRV, DRV_KEY, 'CONFIG_BAD_BOOLEAN_VALUE', DRV_KEY],
      ['diff.renames', REN, REN_KEY, 'CONFIG_BAD_BOOLEAN_VALUE', REN_KEY],
      ...RENAME_LIMIT_ROWS,
      ...IGNORE_SUBMODULES_ROWS,
    ] as const
  ).map(
    ([label, fragment, key, code, marker]) =>
      [`${verb.name} on ${label}`, verb, fragment, key, code, marker] as const,
  ),
);

afterAll(async () => {
  await Promise.all(createdDirs.map((d) => rm(d, { recursive: true, force: true })));
});

describe.skipIf(!GIT_AVAILABLE)('Given a malformed diff key, When a ui-class verb runs', () => {
  it.each(ROWS)(
    'Then %s refuses in git and in tsgit',
    async (_label, verb, fragment, key, code, marker) => {
      // Arrange
      const { theirs, ours } = await twin(`ui-${verb.name}`, fragment);

      // Act
      const expected = runTheirs(theirs, verb.args);
      const data = await refusalOf(ours, verb.run);

      // Assert
      expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
      expect(expected.stderr).toContain(marker);
      expect(data).toMatchObject({ code, key });
    },
    SETUP_TIMEOUT,
  );
});

describe.skipIf(!GIT_AVAILABLE)('Given core.ignorecase and a driver key, When log runs', () => {
  it.each([
    ['ignorecase first', IC + DRV, IC_KEY],
    ['driver first', DRV + IC, DRV_KEY],
  ] as const)(
    'Then %s names the lowest line',
    async (_label, fragment, key) => {
      // Arrange
      const { theirs, ours } = await twin('order', fragment);

      // Act
      const expected = runTheirs(theirs, ['log']);
      const data = await refusalOf(ours, (r) => r.log());

      // Assert
      expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
      expect(expected.stderr).toContain(key);
      expect(data).toMatchObject({ key });
    },
    SETUP_TIMEOUT,
  );
});

describe.skipIf(!GIT_AVAILABLE)(
  'Given a malformed diff.renames and an unknown revision, When log or show resolves it',
  () => {
    it.each([
      ['log', ['log', 'nosuchrev'], (r: Repository) => r.log({ rev: 'nosuchrev' })],
      ['show', ['show', 'nosuchrev'], (r: Repository) => r.show('nosuchrev')],
    ] as const)(
      'Then %s names the config',
      async (name, args, run) => {
        // Arrange
        const { theirs, ours } = await twin(`rev-${name}`, REN);

        // Act
        const expected = runTheirs(theirs, args);
        const data = await refusalOf(ours, run);

        // Assert
        expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
        expect(expected.stderr).toContain(REN_KEY);
        expect(data).toMatchObject({ code: 'CONFIG_BAD_BOOLEAN_VALUE', key: REN_KEY });
      },
      SETUP_TIMEOUT,
    );
  },
);

describe.skipIf(!GIT_AVAILABLE)(
  'Given a malformed diff.renames on an unborn branch, When log runs',
  () => {
    it(
      'Then log refuses in git and in tsgit',
      async () => {
        // Arrange
        const { theirs, ours } = await twin('unborn', REN);
        for (const dir of [theirs, ours]) git(dir, 'checkout', '-q', '--orphan', 'fresh');

        // Act
        const expected = runTheirs(theirs, ['log']);
        const data = await refusalOf(ours, (r) => r.log());

        // Assert
        expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
        expect(expected.stderr).toContain(REN_KEY);
        expect(data).toMatchObject({ code: 'CONFIG_BAD_BOOLEAN_VALUE', key: REN_KEY });
      },
      SETUP_TIMEOUT,
    );
  },
);

const addNote = (dir: string): void => {
  const env = { ...datedEnv(), GIT_DIR: path.join(dir, '.git'), GIT_WORK_TREE: dir };
  expect(tryRunGitWithExit(['notes', 'add', '-m', 'n', 'HEAD'], { env }).exitCode).toBe(0);
};

const DIFF_READ_VERBS: ReadonlyArray<Verb> = [
  { name: 'diff', args: ['diff'], run: (r) => r.diff() },
  { name: 'reflog', args: ['reflog'], run: (r) => r.reflog() },
  {
    name: 'notes show',
    args: ['notes', 'show', 'HEAD'],
    run: (r) => r.notes.read({ object: 'HEAD' }),
  },
];

const DIFF_READ_ROWS = DIFF_READ_VERBS.flatMap((verb) =>
  (
    [
      ['diff.foo.binary', DRV, DRV_KEY],
      ['diff.renames', REN, REN_KEY],
    ] as const
  ).map(([label, fragment, key]) => [`${verb.name} on ${label}`, verb, fragment, key] as const),
);

describe.skipIf(!GIT_AVAILABLE)(
  'Given a malformed diff key, When diff, reflog or notes show runs',
  () => {
    it.each(DIFF_READ_ROWS)(
      'Then %s refuses in git and in tsgit',
      async (_label, verb, fragment, key) => {
        // Arrange
        const { theirs, ours } = await twin(
          `read-${verb.name.replace(' ', '-')}`,
          fragment,
          addNote,
        );

        // Act
        const expected = runTheirs(theirs, verb.args);
        const data = await refusalOf(ours, verb.run);

        // Assert
        expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
        expect(expected.stderr).toContain(key);
        expect(data).toMatchObject({ code: 'CONFIG_BAD_BOOLEAN_VALUE', key });
      },
      SETUP_TIMEOUT,
    );
  },
);

describe.skipIf(!GIT_AVAILABLE)(
  'Given a malformed diff.renames, When a reflog or notes verb that reads no diff config runs',
  () => {
    it.each([
      [
        'reflog expire --all',
        ['reflog', 'expire', '--all'],
        (r: Repository) => r.reflog({ action: 'expire', all: true }),
      ],
      [
        'reflog delete',
        ['reflog', 'delete', 'HEAD@{0}'],
        (r: Repository) => r.reflog({ action: 'delete', ref: 'HEAD', index: 0 }),
      ],
      ['notes list', ['notes', 'list'], (r: Repository) => r.notes.list()],
      [
        'notes add',
        ['notes', 'add', '-m', 'n', 'HEAD'],
        (r: Repository) =>
          r.notes.add({ object: 'HEAD', content: new TextEncoder().encode('n\n') }),
      ],
    ] as const)(
      'Then %s succeeds in git and in tsgit',
      async (name, args, run) => {
        // Arrange
        const { theirs, ours } = await twin(`none-${name.replace(/ /g, '-')}`, REN + IDENTITY);

        // Act
        const expected = runTheirs(theirs, args);
        const data = await refusalOf(ours, run);

        // Assert
        expect(expected.exitCode).toBe(0);
        expect(data).toBeUndefined();
      },
      SETUP_TIMEOUT,
    );
  },
);

describe.skipIf(!GIT_AVAILABLE)('Given two malformed keys, When notes show or reflog runs', () => {
  it.each([
    [
      'notes show',
      ['notes', 'show', 'HEAD'],
      (r: Repository) => r.notes.read({ object: 'HEAD' }),
      REN + IC,
      IC_KEY,
    ],
    [
      'notes show',
      ['notes', 'show', 'HEAD'],
      (r: Repository) => r.notes.read({ object: 'HEAD' }),
      DRV + IC,
      IC_KEY,
    ],
    ['reflog', ['reflog'], (r: Repository) => r.reflog(), DRV + IC, DRV_KEY],
  ] as const)(
    'Then %s names the key git names',
    async (name, args, run, fragment, key) => {
      // Arrange
      const { theirs, ours } = await twin(
        `order-${name.replace(' ', '-')}-${fragment.length}`,
        fragment,
        addNote,
      );

      // Act
      const expected = runTheirs(theirs, args);
      const data = await refusalOf(ours, run);

      // Assert
      expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
      expect(expected.stderr).toContain(key);
      expect(data).toMatchObject({ key });
    },
    SETUP_TIMEOUT,
  );
});

describe.skipIf(!GIT_AVAILABLE)(
  'Given a malformed diff.renames in a bare repository, When log and reflog run',
  () => {
    it.each([
      ['log', ['log', '-1'], (r: Repository) => r.log({ limit: 1 })],
      ['reflog', ['reflog'], (r: Repository) => r.reflog()],
    ] as const)(
      'Then %s refuses in git and in tsgit',
      async (name, args, run) => {
        // Arrange
        const { theirs, ours } = await twin(`bare-${name}`, '');
        const bareTheirs = `${theirs}-origin`;
        const bareOurs = `${ours}-bare`;
        createdDirs.push(bareOurs);
        await cp(bareTheirs, bareOurs, { recursive: true });
        await appendFile(path.join(bareTheirs, 'config'), REN);
        await appendFile(path.join(bareOurs, 'config'), REN);

        // Act
        const expected = runTheirs(bareTheirs, args);
        const data = await refusalOf(bareOurs, run);

        // Assert
        expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
        expect(expected.stderr).toContain(REN_KEY);
        expect(data).toMatchObject({ code: 'CONFIG_BAD_BOOLEAN_VALUE', key: REN_KEY });
      },
      SETUP_TIMEOUT,
    );
  },
);

const USERDIFF_VERBS: ReadonlyArray<Verb> = [
  { name: 'grep', args: ['grep', '1'], run: (r) => r.grep({ patterns: [/1/] }) },
  { name: 'blame', args: ['blame', 'a'], run: (r) => r.blame('a') },
  {
    name: 'cat-file -p',
    args: ['cat-file', '-p', 'HEAD'],
    run: async (r) => r.catFile({ ids: [revParseStdout(await r.revParse('HEAD'))] }),
  },
  {
    name: 'cat-file blob',
    args: ['cat-file', 'blob', 'HEAD:a'],
    run: async (r) => r.catFile({ ids: [revParseStdout(await r.revParse('HEAD:a'))] }),
  },
];

const slugOf = (name: string): string => name.replaceAll(' ', '-');

describe.skipIf(!GIT_AVAILABLE)(
  'Given a malformed diff driver key, When grep, blame or cat-file runs',
  () => {
    it.each(USERDIFF_VERBS)(
      'Then %s refuses in git and in tsgit',
      async (verb) => {
        // Arrange
        const { theirs, ours } = await twin(`drv-${slugOf(verb.name)}`, DRV);

        // Act
        const expected = runTheirs(theirs, verb.args);
        const data = await refusalOf(ours, verb.run);

        // Assert
        expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
        expect(expected.stderr).toContain(DRV_KEY);
        expect(data).toMatchObject({ code: 'CONFIG_BAD_BOOLEAN_VALUE', key: DRV_KEY });
      },
      SETUP_TIMEOUT,
    );
  },
);

describe.skipIf(!GIT_AVAILABLE)(
  'Given a malformed diff.renames, When grep, blame or cat-file runs',
  () => {
    it.each(USERDIFF_VERBS)(
      'Then %s resolves in git and in tsgit',
      async (verb) => {
        // Arrange
        const { theirs, ours } = await twin(`ren-${slugOf(verb.name)}`, REN);

        // Act
        const expected = runTheirs(theirs, verb.args);
        const data = await refusalOf(ours, verb.run);

        // Assert
        expect(expected.exitCode).toBe(0);
        expect(data).toBeUndefined();
      },
      SETUP_TIMEOUT,
    );
  },
);

const VALUELESS_ALGORITHM = '[diff "foo"]\n\talgorithm\n';
const BOGUS_ALGORITHM = '[diff]\n\talgorithm = bogus\n';

describe.skipIf(!GIT_AVAILABLE)('Given a valueless diff driver algorithm, When grep runs', () => {
  it(
    'Then it refuses in git and in tsgit',
    async () => {
      // Arrange
      const { theirs, ours } = await twin('k1-grep', VALUELESS_ALGORITHM);

      // Act
      const expected = runTheirs(theirs, ['grep', '1']);
      const data = await refusalOf(ours, (r) => r.grep({ patterns: [/1/] }));

      // Assert
      expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
      expect(data).toMatchObject({ code: 'CONFIG_MISSING_VALUE', key: 'diff.foo.algorithm' });
    },
    SETUP_TIMEOUT,
  );
});

describe.skipIf(!GIT_AVAILABLE)('Given an unknown diff.algorithm, When blame and grep run', () => {
  it(
    'Then blame refuses and grep resolves, in git and in tsgit',
    async () => {
      // Arrange
      const blameTwin = await twin('k11-blame', BOGUS_ALGORITHM);
      const grepTwin = await twin('k11-grep', BOGUS_ALGORITHM);

      // Act
      const blameGit = runTheirs(blameTwin.theirs, ['blame', 'a']);
      const blameData = await refusalOf(blameTwin.ours, (r) => r.blame('a'));
      const grepGit = runTheirs(grepTwin.theirs, ['grep', '1']);
      const grepData = await refusalOf(grepTwin.ours, (r) => r.grep({ patterns: [/1/] }));

      // Assert
      expect(blameGit.exitCode).toBe(GIT_FATAL_EXIT);
      expect(blameData).toMatchObject({
        code: 'CONFIG_UNKNOWN_VALUE',
        key: 'diff.algorithm',
        value: 'bogus',
      });
      expect(grepGit.exitCode).toBe(0);
      expect(grepData).toBeUndefined();
    },
    SETUP_TIMEOUT,
  );
});

describe.skipIf(!GIT_AVAILABLE)('Given core.ignorecase and a driver key, When grep runs', () => {
  it.each([
    ['ignorecase first', IC + DRV, IC_KEY],
    ['driver first', DRV + IC, DRV_KEY],
  ] as const)(
    'Then %s: the lowest line wins in git and in tsgit',
    async (_label, fragment, key) => {
      // Arrange
      const { theirs, ours } = await twin(`race-grep-${key}`, fragment);

      // Act
      const expected = runTheirs(theirs, ['grep', '1']);
      const data = await refusalOf(ours, (r) => r.grep({ patterns: [/1/] }));

      // Assert
      expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
      expect(expected.stderr).toContain(key);
      expect(data).toMatchObject({ key });
    },
    SETUP_TIMEOUT,
  );
});

const STATUS_RENAMES = '[status]\n\trenames = maybe\n';
const STATUS_RENAMES_FALSE = '[status]\n\trenames = false\n';
const STATUS_RENAMES_TRUE = '[status]\n\trenames = true\n';
const WORK_TREE_REFUSAL = 'this operation must be run in a work tree';

const STATUS_VERBS: ReadonlyArray<Verb> = [
  { name: 'status', args: ['status'], run: (r) => r.status() },
  {
    name: 'commit',
    args: ['commit', '--allow-empty', '-m', 'x'],
    run: (r) => r.commit({ message: 'x', allowEmpty: true }),
  },
];

const STATUS_REFUSAL_ROWS = STATUS_VERBS.flatMap((verb) =>
  (
    [
      ['diff.foo.binary', DRV, DRV_KEY, 'CONFIG_BAD_BOOLEAN_VALUE', DRV_KEY],
      ['diff.renames', REN, REN_KEY, 'CONFIG_BAD_BOOLEAN_VALUE', REN_KEY],
      [
        'status.renames',
        STATUS_RENAMES,
        'status.renames',
        'CONFIG_BAD_BOOLEAN_VALUE',
        'status.renames',
      ],
      [
        'diff.renames before status.renames=true',
        REN + STATUS_RENAMES_TRUE,
        REN_KEY,
        'CONFIG_BAD_BOOLEAN_VALUE',
        REN_KEY,
      ],
      [
        'a bogus diff.algorithm',
        BOGUS_ALGORITHM,
        ALGORITHM_KEY,
        'CONFIG_UNKNOWN_VALUE',
        ALGORITHM_KEY,
      ],
      [
        'a valueless diff.algorithm',
        '[diff]\n\talgorithm\n',
        ALGORITHM_KEY,
        'CONFIG_MISSING_VALUE',
        ALGORITHM_KEY,
      ],
      ...IGNORE_SUBMODULES_ROWS,
    ] as const
  ).map(
    ([label, fragment, key, code, marker]) =>
      [`${verb.name} on ${label}`, verb, fragment, key, code, marker] as const,
  ),
);

describe.skipIf(!GIT_AVAILABLE)(
  'Given a malformed key status reads, When status or commit runs',
  () => {
    it.each(STATUS_REFUSAL_ROWS)(
      'Then %s refuses in git and in tsgit',
      async (name, verb, fragment, key, code, marker) => {
        // Arrange
        const { theirs, ours } = await twin(`st-${slugOf(name)}`, fragment);

        // Act
        const expected = runTheirs(theirs, verb.args);
        const data = await refusalOf(ours, verb.run);

        // Assert
        expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
        expect(expected.stderr).toContain(marker);
        expect(data).toMatchObject({ code, key });
      },
      SETUP_TIMEOUT,
    );
  },
);

describe.skipIf(!GIT_AVAILABLE)(
  'Given a status.renames that masks diff.renames, When status runs',
  () => {
    it.each([
      ['status.renames=false before diff.renames', STATUS_RENAMES_FALSE + REN],
      ['status.renames=true before diff.renames', STATUS_RENAMES_TRUE + REN],
    ] as const)(
      'Then %s resolves in git and in tsgit',
      async (label, fragment) => {
        // Arrange
        const { theirs, ours } = await twin(`st-mask-${slugOf(label)}`, fragment);

        // Act
        const expected = runTheirs(theirs, ['status']);
        const data = await refusalOf(ours, (r) => r.status());

        // Assert
        expect(expected.exitCode).toBe(0);
        expect(data).toBeUndefined();
      },
      SETUP_TIMEOUT,
    );
  },
);

describe.skipIf(!GIT_AVAILABLE)(
  'Given a malformed status.renames, When describe --dirty runs',
  () => {
    it(
      'Then it resolves in git and in tsgit',
      async () => {
        // Arrange
        const { theirs, ours } = await twin('st-describe-dirty', STATUS_RENAMES);

        // Act
        const expected = runTheirs(theirs, ['describe', '--dirty']);
        const data = await refusalOf(ours, (r) => r.describe(undefined, { dirty: true }));

        // Assert
        expect(expected.exitCode).toBe(0);
        expect(data).toBeUndefined();
      },
      SETUP_TIMEOUT,
    );
  },
);

describe.skipIf(!GIT_AVAILABLE)(
  'Given a bare repository with a malformed key, When status or commit runs',
  () => {
    it.each(
      STATUS_VERBS.flatMap((verb) =>
        (
          [
            ['core.ignorecase', IC],
            ['diff.foo.binary', DRV],
            ['diff.renames', REN],
          ] as const
        ).map(([label, fragment]) => [`${verb.name} on ${label}`, verb, fragment] as const),
      ),
    )(
      'Then %s needs a work tree in git and in tsgit',
      async (name, verb, fragment) => {
        // Arrange
        const fixture = await buildFixture(`st-bare-${slugOf(name)}`);
        const theirs = `${fixture}-origin`;
        const ours = `${fixture}-bare-ours`;
        createdDirs.push(ours);
        await cp(theirs, ours, { recursive: true });
        await appendFile(path.join(theirs, 'config'), fragment);
        await appendFile(path.join(ours, 'config'), fragment);

        // Act
        const expected = runTheirs(theirs, verb.args);
        const data = await refusalOf(ours, verb.run);

        // Assert
        expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
        expect(expected.stderr).toContain(WORK_TREE_REFUSAL);
        expect(data).toMatchObject({ code: 'WORK_TREE_REQUIRED', operation: verb.name });
      },
      SETUP_TIMEOUT,
    );
  },
);

const plantMergeHead = (dir: string): void => {
  const head = git(dir, 'rev-parse', 'side').trim();
  writeFileSync(path.join(dir, '.git', 'MERGE_HEAD'), `${head}\n`);
};

const MERGE_VERBS: ReadonlyArray<Verb> = [
  { name: 'merge', args: ['merge', 'side'], run: (r) => r.merge.run({ rev: 'side' }) },
  { name: 'merge --abort', args: ['merge', '--abort'], run: (r) => r.merge.abort() },
  { name: 'merge --continue', args: ['merge', '--continue'], run: (r) => r.merge.continue() },
];

const MERGE_ROWS = MERGE_VERBS.flatMap((verb) =>
  (
    [
      ['diff.foo.binary', DRV, DRV_KEY],
      ['diff.renames', REN, REN_KEY],
    ] as const
  ).map(([label, fragment, key]) => [`${verb.name} on ${label}`, verb, fragment, key] as const),
);

describe.skipIf(!GIT_AVAILABLE)('Given a malformed diff key, When a merge verb runs', () => {
  it.each(MERGE_ROWS)(
    'Then %s refuses in git and in tsgit',
    async (name, verb, fragment, key) => {
      // Arrange
      const { theirs, ours } = await twin(`mg-${slugOf(name)}`, fragment);

      // Act
      const expected = runTheirs(theirs, verb.args);
      const data = await refusalOf(ours, verb.run);

      // Assert
      expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
      expect(expected.stderr).toContain(key);
      expect(data).toMatchObject({ code: 'CONFIG_BAD_BOOLEAN_VALUE', key });
    },
    SETUP_TIMEOUT,
  );
});

const PULL_VERBS: ReadonlyArray<Verb> = [
  { name: 'pull', args: ['pull', '--no-rebase'], run: (r) => r.pull({ rebase: false }) },
  { name: 'pull', args: ['pull', '--rebase'], run: (r) => r.pull({ rebase: true }) },
  { name: 'pull', args: ['pull', '--ff-only'], run: (r) => r.pull({ fastForward: 'only' }) },
];

const PULL_ROWS = PULL_VERBS.flatMap((verb) =>
  (
    [
      ['diff.foo.binary', DRV, DRV_KEY],
      ['diff.renames', REN, REN_KEY],
    ] as const
  ).map(
    ([label, fragment, key]) =>
      [`${verb.args.join(' ')} on ${label}`, verb, fragment, key] as const,
  ),
);

describe.skipIf(!GIT_AVAILABLE)('Given a driver key and core.ignorecase, When pull runs', () => {
  it(
    'Then core.ignorecase is named in git and in tsgit',
    async () => {
      // Arrange
      const { theirs, ours } = await twin('pl-drv-ic', DRV + IC);

      // Act
      const expected = runTheirs(theirs, ['pull', '--no-rebase']);
      const data = await refusalOf(ours, (r) => r.pull({ rebase: false }));

      // Assert
      expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
      expect(expected.stderr).toContain(IC_KEY);
      expect(data).toMatchObject(IGNORECASE_REFUSAL);
    },
    SETUP_TIMEOUT,
  );
});

describe.skipIf(!GIT_AVAILABLE)('Given a malformed diff key, When pull runs', () => {
  it.each(PULL_ROWS)(
    'Then %s refuses before fetching in git and in tsgit',
    async (name, verb, fragment, key) => {
      // Arrange
      const { theirs, ours } = await twin(`pl-${slugOf(name)}`, fragment);

      // Act
      const expected = runTheirs(theirs, verb.args);
      const data = await refusalOf(ours, verb.run);

      // Assert
      expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
      expect(expected.stderr).toContain(key);
      expect(data).toMatchObject({ code: 'CONFIG_BAD_BOOLEAN_VALUE', key });
    },
    SETUP_TIMEOUT,
  );
});

describe.skipIf(!GIT_AVAILABLE)(
  'Given a malformed diff key above core.ignorecase, When pull runs',
  () => {
    it.each([['diff.renames', REN + IC]] as const)(
      'Then pull on %s names core.ignorecase first in git and in tsgit',
      async (label, fragment) => {
        // Arrange
        const { theirs, ours } = await twin(`pl-race-${slugOf(label)}`, fragment);

        // Act
        const expected = runTheirs(theirs, ['pull', '--no-rebase']);
        const data = await refusalOf(ours, (r: Repository) => r.pull({ rebase: false }));

        // Assert
        expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
        expect(expected.stderr).toContain(IC_KEY);
        expect(data).toMatchObject({ code: 'CONFIG_BAD_BOOLEAN_VALUE', key: IC_KEY });
      },
      SETUP_TIMEOUT,
    );
  },
);

describe.skipIf(!GIT_AVAILABLE)(
  'Given a bare repository with core.ignorecase malformed, When pull runs',
  () => {
    it(
      'Then pull needs a work tree in git and in tsgit',
      async () => {
        // Arrange
        const fixture = await buildFixture('pl-bare');
        const theirs = `${fixture}-origin`;
        const ours = `${fixture}-bare-ours`;
        createdDirs.push(ours);
        await cp(theirs, ours, { recursive: true });
        await appendFile(path.join(theirs, 'config'), IC);
        await appendFile(path.join(ours, 'config'), IC);

        // Act
        const expected = runTheirs(theirs, ['pull']);
        const data = await refusalOf(ours, (r: Repository) => r.pull());

        // Assert
        expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
        expect(expected.stderr).toContain(WORK_TREE_REFUSAL);
        expect(data).toMatchObject({ code: 'WORK_TREE_REQUIRED', operation: 'pull' });
      },
      SETUP_TIMEOUT,
    );
  },
);

describe.skipIf(!GIT_AVAILABLE)(
  'Given a malformed key above core.ignorecase, When merge runs',
  () => {
    it.each([
      ['merge side', ['merge', 'side'], (r: Repository) => r.merge.run({ rev: 'side' })],
    ] as const)(
      'Then %s names the driver key, the lowest line, in git and in tsgit',
      async (name, args, run) => {
        // Arrange
        const { theirs, ours } = await twin(`mg-race-${slugOf(name)}`, DRV + IC);

        // Act
        const expected = runTheirs(theirs, args);
        const data = await refusalOf(ours, run);

        // Assert
        expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
        expect(expected.stderr).toContain(DRV_KEY);
        expect(data).toMatchObject({ key: DRV_KEY });
      },
      SETUP_TIMEOUT,
    );
  },
);

describe.skipIf(!GIT_AVAILABLE)(
  'Given diff.renames then diff.renames=true, When merge runs',
  () => {
    it(
      'Then the first value refuses in git and in tsgit',
      async () => {
        // Arrange
        const { theirs, ours } = await twin('mg-o34', `${REN}[diff]\n\trenames = true\n`);

        // Act
        const expected = runTheirs(theirs, ['merge', 'side']);
        const data = await refusalOf(ours, (r) => r.merge.run({ rev: 'side' }));

        // Assert
        expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
        expect(expected.stderr).toContain(REN_KEY);
        expect(data).toMatchObject({ code: 'CONFIG_BAD_BOOLEAN_VALUE', key: REN_KEY });
      },
      SETUP_TIMEOUT,
    );
  },
);

describe.skipIf(!GIT_AVAILABLE)(
  'Given a malformed diff.renames, When merge names no revision',
  () => {
    it(
      'Then the config refuses before the revision in git and in tsgit',
      async () => {
        // Arrange
        const { theirs, ours } = await twin('mg-o37', REN);

        // Act
        const expected = runTheirs(theirs, ['merge', 'nosuchrev']);
        const data = await refusalOf(ours, (r) => r.merge.run({ rev: 'nosuchrev' }));

        // Assert
        expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
        expect(expected.stderr).toContain(REN_KEY);
        expect(data).toMatchObject({ code: 'CONFIG_BAD_BOOLEAN_VALUE', key: REN_KEY });
      },
      SETUP_TIMEOUT,
    );
  },
);

describe.skipIf(!GIT_AVAILABLE)('Given a merge in progress, When merge runs on a bad key', () => {
  it.each([
    ['diff.foo.binary', DRV, DRV_KEY],
    ['diff.renames', REN, REN_KEY],
  ] as const)(
    'Then %s refuses before the pending merge in git and in tsgit',
    async (label, fragment, key) => {
      // Arrange
      const { theirs, ours } = await twin(`mg-o39-${label}`, fragment, plantMergeHead);

      // Act
      const expected = runTheirs(theirs, ['merge', 'side']);
      const data = await refusalOf(ours, (r) => r.merge.run({ rev: 'side' }));

      // Assert
      expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
      expect(expected.stderr).toContain(key);
      expect(data).toMatchObject({ code: 'CONFIG_BAD_BOOLEAN_VALUE', key });
    },
    SETUP_TIMEOUT,
  );
});

describe.skipIf(!GIT_AVAILABLE)(
  'Given a bare repository with a malformed key, When merge runs',
  () => {
    it.each([
      ['core.ignorecase', IC],
      ['diff.foo.binary', DRV],
      ['diff.renames', REN],
    ] as const)(
      'Then %s needs a work tree in git and in tsgit',
      async (label, fragment) => {
        // Arrange
        const fixture = await buildFixture(`mg-bare-${label}`);
        const theirs = `${fixture}-origin`;
        const ours = `${fixture}-bare-ours`;
        createdDirs.push(ours);
        await cp(theirs, ours, { recursive: true });
        await appendFile(path.join(theirs, 'config'), fragment);
        await appendFile(path.join(ours, 'config'), fragment);

        // Act
        const expected = runTheirs(theirs, ['merge', 'main']);
        const data = await refusalOf(ours, (r) => r.merge.run({ rev: 'main' }));

        // Assert
        expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
        expect(expected.stderr).toContain(WORK_TREE_REFUSAL);
        expect(data).toMatchObject({ code: 'WORK_TREE_REQUIRED', operation: 'merge' });
      },
      SETUP_TIMEOUT,
    );
  },
);

describe.skipIf(!GIT_AVAILABLE)('Given a driver key and core.ignorecase, When merge runs', () => {
  it(
    'Then the driver key on the lower line refuses in git and in tsgit',
    async () => {
      // Arrange
      const { theirs, ours } = await twin('mg-pin', DRV + IC);

      // Act
      const expected = runTheirs(theirs, ['merge', 'side']);
      const data = await refusalOf(ours, (r) => r.merge.run({ rev: 'side' }));

      // Assert
      expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
      expect(expected.stderr).toContain(DRV_KEY);
      expect(data).toMatchObject({ key: DRV_KEY });
    },
    SETUP_TIMEOUT,
  );
});

const gitStep = (dir: string, ...args: ReadonlyArray<string>): void => {
  expect(runTheirs(dir, args).exitCode).toBe(0);
};

const commitEdit = (dir: string, name: string, body: string): void => {
  writeFileSync(path.join(dir, name), body);
  gitStep(dir, 'commit', '-q', '-am', `edit ${name}`);
};

/** `clash` and `main` both rewrite `a`: picking or rebasing one over the other stops on a conflict. */
const plantClash = (dir: string): void => {
  gitStep(dir, 'checkout', '-q', '-b', 'clash', 'main~1');
  commitEdit(dir, 'a', 'clash\n');
  gitStep(dir, 'checkout', '-q', 'main');
  commitEdit(dir, 'a', 'main\n');
};

const stopOn = (...args: ReadonlyArray<string>) => {
  return (dir: string): void => {
    plantClash(dir);
    expect(runTheirs(dir, args).exitCode).toBe(1);
  };
};

const stopOnRevert = (dir: string): void => {
  plantClash(dir);
  commitEdit(dir, 'a', 'later\n');
  expect(runTheirs(dir, ['revert', 'HEAD~1']).exitCode).toBe(1);
};

const resolveStop = (dir: string): void => {
  writeFileSync(path.join(dir, 'a'), 'resolved\n');
  gitStep(dir, 'add', 'a');
};

const commitByHand = (dir: string): void => {
  gitStep(dir, 'commit', '-q', '-m', 'resolved by hand');
};

const stoppedAndResolved = (...args: ReadonlyArray<string>) => {
  const stop = stopOn(...args);
  return (dir: string): void => {
    stop(dir);
    resolveStop(dir);
  };
};

const stoppedAndCommitted = (...args: ReadonlyArray<string>) => {
  const resolved = stoppedAndResolved(...args);
  return (dir: string): void => {
    resolved(dir);
    commitByHand(dir);
  };
};

const commitNew = (dir: string, name: string): void => {
  writeFileSync(path.join(dir, name), `${name}\n`);
  gitStep(dir, 'add', name);
  gitStep(dir, 'commit', '-q', '-m', `add ${name}`);
};

const stopWithMorePicks = (dir: string): void => {
  plantClash(dir);
  gitStep(dir, 'checkout', '-q', '-b', 'ahead');
  commitNew(dir, 'e');
  gitStep(dir, 'checkout', '-q', 'main');
  expect(runTheirs(dir, ['cherry-pick', 'clash', 'ahead']).exitCode).toBe(1);
  resolveStop(dir);
  commitByHand(dir);
};

const stopRebaseWithMoreCommits = (dir: string): void => {
  plantClash(dir);
  commitNew(dir, 'e');
  expect(runTheirs(dir, ['rebase', 'clash']).exitCode).toBe(1);
  resolveStop(dir);
  commitByHand(dir);
};

/** A revert stopped on its first commit, resolved and committed by hand, a second revert left. */
const stopRevertWithMoreCommits = (dir: string): void => {
  plantClash(dir);
  commitEdit(dir, 'a', 'later\n');
  commitNew(dir, 'e');
  expect(runTheirs(dir, ['revert', '--no-edit', 'HEAD~2', 'HEAD']).exitCode).toBe(1);
  resolveStop(dir);
  commitByHand(dir);
};

const plantAhead = (dir: string): void => {
  gitStep(dir, 'checkout', '-q', '-b', 'ahead');
  commitEdit(dir, 'c', 'ahead\n');
  gitStep(dir, 'checkout', '-q', 'main');
};

const plantTopic = (dir: string, second: 'clean' | 'clashing'): void => {
  plantClash(dir);
  gitStep(dir, 'checkout', '-q', '-b', 'topic', 'main~1');
  commitNew(dir, 'x');
  if (second === 'clean') commitNew(dir, 'e');
  else commitEdit(dir, 'a', 'clash\n');
};

interface InteractiveStop {
  readonly second: 'clean' | 'clashing';
  /** A `sed` script turning the generated todo into the one the test drives. */
  readonly todo: string;
  readonly exit: number;
  readonly resolve?: (dir: string) => void;
}

const stopInteractive = (stop: InteractiveStop) => {
  return (dir: string): void => {
    plantTopic(dir, stop.second);
    const env = { ...datedEnv(), GIT_SEQUENCE_EDITOR: `sed -i.bak -e '${stop.todo}'` };
    expect(tryRunGitWithExit(['-C', dir, 'rebase', '-i', 'main'], { env }).exitCode).toBe(
      stop.exit,
    );
    stop.resolve?.(dir);
  };
};

const stageNewFile = (dir: string): void => {
  writeFileSync(path.join(dir, 'y'), 'y\n');
  gitStep(dir, 'add', 'y');
};

const EDIT_FIRST = '1s/^pick/edit/';
const EDIT_STOP_WITH_PICK_LEFT = stopInteractive({ second: 'clean', todo: EDIT_FIRST, exit: 0 });
const EDIT_STOP_AMENDED = stopInteractive({
  second: 'clean',
  todo: `${EDIT_FIRST};2d`,
  exit: 0,
  resolve: stageNewFile,
});
const FIXUP_STOP_RESOLVED = stopInteractive({
  second: 'clashing',
  todo: '2s/^pick/fixup/',
  exit: 1,
  resolve: resolveStop,
});

interface SequencerRow {
  readonly name: string;
  readonly fragment: string;
  readonly prepare?: (dir: string) => void;
  readonly args: ReadonlyArray<string>;
  readonly run: (repo: Repository) => Promise<unknown>;
  readonly refusal?: { readonly code: string; readonly key: string };
  readonly refusedExit?: number;
}

const BAD_BOOLEAN = 'CONFIG_BAD_BOOLEAN_VALUE';
const BAD_NUMERIC = 'CONFIG_BAD_NUMERIC_VALUE';
const IGNORECASE_REFUSAL = { code: BAD_BOOLEAN, key: IC_KEY } as const;
const DRV_REFUSAL = { code: BAD_BOOLEAN, key: DRV_KEY } as const;
const REN_REFUSAL = { code: BAD_BOOLEAN, key: REN_KEY } as const;
const STATUS_REN_REFUSAL = { code: BAD_BOOLEAN, key: 'status.renames' } as const;
const LIMIT_REFUSAL = { code: BAD_NUMERIC, key: RENAME_LIMIT_KEY } as const;

const CHERRY_PICK_ROWS: ReadonlyArray<SequencerRow> = [
  {
    name: 'cherry-pick on diff.foo.binary',
    fragment: DRV,
    args: ['cherry-pick', 'side'],
    run: (r) => r.cherryPick.run({ commits: ['side'] }),
    refusal: DRV_REFUSAL,
  },
  {
    name: 'cherry-pick on diff.renames',
    fragment: REN,
    args: ['cherry-pick', 'side'],
    run: (r) => r.cherryPick.run({ commits: ['side'] }),
    refusal: REN_REFUSAL,
  },
  {
    name: 'cherry-pick of a missing revision on diff.renamelimit',
    fragment: RENAME_LIMIT,
    args: ['cherry-pick', 'nosuchrev'],
    run: (r) => r.cherryPick.run({ commits: ['nosuchrev'] }),
    refusal: LIMIT_REFUSAL,
  },
  {
    name: 'cherry-pick --abort on diff.foo.binary',
    fragment: DRV,
    prepare: stopOn('cherry-pick', 'clash'),
    args: ['cherry-pick', '--abort'],
    run: (r) => r.cherryPick.abort(),
    refusal: DRV_REFUSAL,
  },
  {
    name: 'cherry-pick --abort on diff.renames',
    fragment: REN,
    prepare: stopOn('cherry-pick', 'clash'),
    args: ['cherry-pick', '--abort'],
    run: (r) => r.cherryPick.abort(),
  },
  {
    name: 'cherry-pick --skip on diff.foo.binary',
    fragment: DRV,
    prepare: stopOn('cherry-pick', 'clash'),
    args: ['cherry-pick', '--skip'],
    run: (r) => r.cherryPick.skip(),
    refusal: DRV_REFUSAL,
  },
  {
    name: 'cherry-pick --skip on diff.renames',
    fragment: REN,
    prepare: stopOn('cherry-pick', 'clash'),
    args: ['cherry-pick', '--skip'],
    run: (r) => r.cherryPick.skip(),
  },
  {
    name: 'cherry-pick --continue on diff.foo.binary',
    fragment: DRV,
    prepare: stopOn('cherry-pick', 'clash'),
    args: ['cherry-pick', '--continue'],
    run: (r) => r.cherryPick.continue(),
    refusal: DRV_REFUSAL,
  },
  {
    name: 'cherry-pick --continue on diff.renames over an unresolved conflict',
    fragment: REN,
    prepare: stopOn('cherry-pick', 'clash'),
    args: ['cherry-pick', '--continue'],
    run: (r) => r.cherryPick.continue(),
    refusal: REN_REFUSAL,
  },
  {
    name: 'cherry-pick --continue on diff.renames over a resolved conflict',
    fragment: REN,
    prepare: stoppedAndResolved('cherry-pick', 'clash'),
    args: ['cherry-pick', '--continue'],
    run: (r) => r.cherryPick.continue(),
    refusal: REN_REFUSAL,
  },
  {
    name: 'cherry-pick --continue on diff.renames over a resolution committed by hand',
    fragment: REN,
    prepare: stopWithMorePicks,
    args: ['cherry-pick', '--continue'],
    run: (r) => r.cherryPick.continue(),
    refusal: REN_REFUSAL,
  },
  {
    name: 'cherry-pick --continue on status.renames over a resolution committed by hand',
    fragment: STATUS_RENAMES + IDENTITY,
    prepare: stopWithMorePicks,
    args: ['cherry-pick', '--continue'],
    run: (r) => r.cherryPick.continue(),
  },
  {
    name: 'cherry-pick --continue on status.renames over a resolved conflict',
    fragment: STATUS_RENAMES,
    prepare: stoppedAndResolved('cherry-pick', 'clash'),
    args: ['cherry-pick', '--continue'],
    run: (r) => r.cherryPick.continue(),
    refusal: STATUS_REN_REFUSAL,
  },
  {
    name: 'cherry-pick --continue on diff.renames above status.renames',
    fragment: REN + STATUS_RENAMES_TRUE,
    prepare: stoppedAndResolved('cherry-pick', 'clash'),
    args: ['cherry-pick', '--continue'],
    run: (r) => r.cherryPick.continue(),
    refusal: REN_REFUSAL,
  },
  {
    name: 'cherry-pick --continue on diff.renames below status.renames',
    fragment: STATUS_RENAMES_TRUE + REN + IDENTITY,
    prepare: stoppedAndResolved('cherry-pick', 'clash'),
    args: ['cherry-pick', '--continue'],
    run: (r) => r.cherryPick.continue(),
  },
];

const REVERT_ROWS: ReadonlyArray<SequencerRow> = [
  {
    name: 'revert --continue on status.renames over a resolution committed by hand',
    fragment: STATUS_RENAMES + IDENTITY,
    prepare: stopRevertWithMoreCommits,
    args: ['revert', '--continue'],
    run: (r) => r.revert.continue(),
  },
  {
    name: 'revert --abort on diff.foo.binary',
    fragment: DRV,
    prepare: stopOnRevert,
    args: ['revert', '--abort'],
    run: (r) => r.revert.abort(),
    refusal: DRV_REFUSAL,
  },
  {
    name: 'revert --abort on diff.renames',
    fragment: REN,
    prepare: stopOnRevert,
    args: ['revert', '--abort'],
    run: (r) => r.revert.abort(),
  },
  {
    name: 'revert --skip on diff.foo.binary',
    fragment: DRV,
    prepare: stopOnRevert,
    args: ['revert', '--skip'],
    run: (r) => r.revert.skip(),
    refusal: DRV_REFUSAL,
  },
  {
    name: 'revert --skip on diff.renames',
    fragment: REN,
    prepare: stopOnRevert,
    args: ['revert', '--skip'],
    run: (r) => r.revert.skip(),
  },
  {
    name: 'revert --continue on diff.foo.binary',
    fragment: DRV,
    prepare: stopOnRevert,
    args: ['revert', '--continue'],
    run: (r) => r.revert.continue(),
    refusal: DRV_REFUSAL,
  },
  {
    name: 'revert --continue on diff.renames over an unresolved conflict',
    fragment: REN,
    prepare: stopOnRevert,
    args: ['revert', '--continue'],
    run: (r) => r.revert.continue(),
    refusal: REN_REFUSAL,
  },
  {
    name: 'revert --continue on diff.renames over a resolved conflict',
    fragment: REN,
    prepare: (dir) => {
      stopOnRevert(dir);
      resolveStop(dir);
    },
    args: ['revert', '--continue'],
    run: (r) => r.revert.continue(),
    refusal: REN_REFUSAL,
  },
];

const REBASE_ROWS: ReadonlyArray<SequencerRow> = [
  {
    name: 'rebase on diff.foo.binary',
    fragment: DRV,
    args: ['rebase', 'side'],
    run: (r) => r.rebase.run({ upstream: 'side' }),
    refusal: DRV_REFUSAL,
  },
  {
    name: 'rebase on diff.renames',
    fragment: REN,
    args: ['rebase', 'side'],
    run: (r) => r.rebase.run({ upstream: 'side' }),
    refusal: REN_REFUSAL,
  },
  {
    name: 'rebase that fast-forwards on diff.foo.binary',
    fragment: DRV,
    prepare: plantAhead,
    args: ['rebase', 'ahead'],
    run: (r) => r.rebase.run({ upstream: 'ahead' }),
    refusal: DRV_REFUSAL,
  },
  {
    name: 'rebase that fast-forwards on diff.renames',
    fragment: REN,
    prepare: plantAhead,
    args: ['rebase', 'ahead'],
    run: (r) => r.rebase.run({ upstream: 'ahead' }),
  },
  {
    name: 'rebase that is up to date on diff.renamelimit',
    fragment: RENAME_LIMIT,
    args: ['rebase', 'HEAD'],
    run: (r) => r.rebase.run({ upstream: 'HEAD' }),
  },
  {
    name: 'rebase on diff.renamelimit above core.ignorecase',
    fragment: RENAME_LIMIT + IC,
    args: ['rebase', 'side'],
    run: (r) => r.rebase.run({ upstream: 'side' }),
    refusal: IGNORECASE_REFUSAL,
  },
  {
    name: 'rebase --skip on diff.foo.binary',
    fragment: DRV,
    prepare: stopOn('rebase', 'clash'),
    args: ['rebase', '--skip'],
    run: (r) => r.rebase.skip(),
    refusal: DRV_REFUSAL,
  },
  {
    name: 'rebase --skip on diff.renames',
    fragment: REN,
    prepare: stopOn('rebase', 'clash'),
    args: ['rebase', '--skip'],
    run: (r) => r.rebase.skip(),
  },
  {
    name: 'rebase --skip on diff.renamelimit above core.ignorecase',
    fragment: RENAME_LIMIT + IC,
    prepare: stopOn('rebase', 'clash'),
    args: ['rebase', '--skip'],
    run: (r) => r.rebase.skip(),
    refusal: IGNORECASE_REFUSAL,
  },
  {
    name: 'rebase --abort on diff.foo.binary',
    fragment: DRV,
    prepare: stopOn('rebase', 'clash'),
    args: ['rebase', '--abort'],
    run: (r) => r.rebase.abort(),
  },
  {
    name: 'rebase on diff.foo.binary above core.ignorecase',
    fragment: DRV + IC,
    args: ['rebase', 'side'],
    run: (r) => r.rebase.run({ upstream: 'side' }),
    refusal: IGNORECASE_REFUSAL,
  },
  {
    name: 'rebase that is up to date on diff.foo.binary',
    fragment: DRV,
    args: ['rebase', 'HEAD'],
    run: (r) => r.rebase.run({ upstream: 'HEAD' }),
  },
  {
    name: 'rebase --abort on diff.renames',
    fragment: REN,
    prepare: stopOn('rebase', 'clash'),
    args: ['rebase', '--abort'],
    run: (r) => r.rebase.abort(),
  },
  {
    name: 'rebase --continue on diff.renames over a resolved conflict',
    fragment: REN,
    prepare: stoppedAndResolved('rebase', 'clash'),
    args: ['rebase', '--continue'],
    run: (r) => r.rebase.continue(),
    refusal: REN_REFUSAL,
    refusedExit: 1,
  },
  {
    name: 'rebase --continue on status.renames over a resolved conflict',
    fragment: STATUS_RENAMES,
    prepare: stoppedAndResolved('rebase', 'clash'),
    args: ['rebase', '--continue'],
    run: (r) => r.rebase.continue(),
    refusal: STATUS_REN_REFUSAL,
    refusedExit: 1,
  },
  {
    name: 'rebase --continue on status.renames over a resolution committed by hand with commits left',
    fragment: STATUS_RENAMES + IDENTITY,
    prepare: stopRebaseWithMoreCommits,
    args: ['rebase', '--continue'],
    run: (r) => r.rebase.continue(),
  },
  {
    name: 'rebase --continue on diff.renames over a resolution committed by hand with commits left',
    fragment: REN,
    prepare: stopRebaseWithMoreCommits,
    args: ['rebase', '--continue'],
    run: (r) => r.rebase.continue(),
    refusal: REN_REFUSAL,
  },
  {
    name: 'rebase --continue on diff.renames over a resolution committed by hand with nothing left',
    fragment: REN,
    prepare: stoppedAndCommitted('rebase', 'clash'),
    args: ['rebase', '--continue'],
    run: (r) => r.rebase.continue(),
  },
  {
    name: 'interactive rebase --continue on diff.renames over an edit stop left as is with a pick left',
    fragment: REN,
    prepare: EDIT_STOP_WITH_PICK_LEFT,
    args: ['rebase', '--continue'],
    run: (r) => r.rebase.continue(),
    refusal: REN_REFUSAL,
  },
  {
    name: 'interactive rebase --continue on diff.renames over an edit stop left as is with nothing left',
    fragment: REN,
    prepare: stopInteractive({ second: 'clean', todo: `${EDIT_FIRST};2d`, exit: 0 }),
    args: ['rebase', '--continue'],
    run: (r) => r.rebase.continue(),
  },
  {
    name: 'interactive rebase --continue on diff.renames over an edit stop amended with staged changes',
    fragment: REN,
    prepare: EDIT_STOP_AMENDED,
    args: ['rebase', '--continue'],
    run: (r) => r.rebase.continue(),
    refusal: REN_REFUSAL,
    refusedExit: 1,
  },
  {
    name: 'interactive rebase --continue on diff.renames over a resolved fixup',
    fragment: REN,
    prepare: FIXUP_STOP_RESOLVED,
    args: ['rebase', '--continue'],
    run: (r) => r.rebase.continue(),
    refusal: REN_REFUSAL,
    refusedExit: 1,
  },
  {
    name: 'interactive rebase --continue on diff.foo.binary over an edit stop left as is',
    fragment: DRV,
    prepare: EDIT_STOP_WITH_PICK_LEFT,
    args: ['rebase', '--continue'],
    run: (r) => r.rebase.continue(),
    refusal: DRV_REFUSAL,
  },
  {
    name: 'interactive rebase --skip on diff.renames over an edit stop with a pick left',
    fragment: REN,
    prepare: EDIT_STOP_WITH_PICK_LEFT,
    args: ['rebase', '--skip'],
    run: (r) => r.rebase.skip(),
    refusal: REN_REFUSAL,
  },
];

const SEQUENCER_ROWS = [...CHERRY_PICK_ROWS, ...REVERT_ROWS, ...REBASE_ROWS].map(
  (row) => [row.name, row] as const,
);

describe.skipIf(!GIT_AVAILABLE)('Given a malformed key, When a sequencer verb runs', () => {
  it.each(SEQUENCER_ROWS)(
    'Then %s answers the same in git and in tsgit',
    async (_name, row) => {
      // Arrange
      const { theirs, ours } = await twin(`seq-${slugOf(row.name)}`, row.fragment, row.prepare);

      // Act
      const expected = runTheirs(theirs, row.args);
      const data = await refusalOf(ours, row.run);

      // Assert
      expect(expected.exitCode).toBe(
        row.refusal === undefined ? 0 : (row.refusedExit ?? GIT_FATAL_EXIT),
      );
      if (row.refusal === undefined) return expect(data).toBeUndefined();
      expect(expected.stderr).toContain(row.refusal.key);
      expect(data).toMatchObject(row.refusal);
    },
    SETUP_TIMEOUT,
  );
});

/** `dup` adds `c` with the bytes `main` already carries: picking it changes nothing. */
const plantRedundant = (dir: string): void => {
  gitStep(dir, 'checkout', '-q', '-b', 'dup', 'main~1');
  commitNew(dir, 'c');
  gitStep(dir, 'checkout', '-q', 'main');
};

interface EmptyStopRow {
  readonly name: string;
  readonly prepare?: (dir: string) => void;
  readonly args: ReadonlyArray<string>;
  readonly run: (repo: Repository) => Promise<unknown>;
  /** The stop-state files whose presence git and tsgit must agree on. */
  readonly stateFiles: ReadonlyArray<string>;
}

const PICK_STATE = ['CHERRY_PICK_HEAD', 'MERGE_MSG', 'sequencer/todo', 'sequencer/head'];
const REVERT_STATE = ['REVERT_HEAD', 'sequencer/todo', 'sequencer/head'];

const EMPTY_STOP_ROWS: ReadonlyArray<EmptyStopRow> = [
  {
    name: 'cherry-pick of a redundant commit',
    prepare: plantRedundant,
    args: ['cherry-pick', 'dup'],
    run: (r) => r.cherryPick.run({ commits: ['dup'] }),
    stateFiles: PICK_STATE,
  },
  {
    name: 'cherry-pick of a sequence led by a redundant commit',
    prepare: plantRedundant,
    args: ['cherry-pick', 'dup', 'side'],
    run: (r) => r.cherryPick.run({ commits: ['dup', 'side'] }),
    stateFiles: PICK_STATE,
  },
  {
    name: 'revert of an absent change',
    args: ['revert', '--no-edit', 'side'],
    run: (r) => r.revert.run({ commits: ['side'] }),
    stateFiles: REVERT_STATE,
  },
  {
    name: 'revert of a sequence led by an absent change',
    args: ['revert', '--no-edit', 'side', 'main'],
    run: (r) => r.revert.run({ commits: ['side', 'main'] }),
    stateFiles: REVERT_STATE,
  },
];

const IGNORE_SUBMODULES_BOGUS = '[diff]\n\tignoreSubmodules = bogus\n';
const EMPTY_STOP_KEYS = [
  [
    'status.renames',
    STATUS_RENAMES,
    "bad boolean config value 'maybe' for 'status.renames'",
    STATUS_REN_REFUSAL,
  ],
  [
    'diff.ignoreSubmodules',
    IGNORE_SUBMODULES_BOGUS,
    'bad --ignore-submodules argument: bogus',
    { code: 'CONFIG_INVALID_ENUM_VALUE', key: 'diff.ignoresubmodules' },
  ],
] as const;

const EMPTY_STOP_CASES = EMPTY_STOP_ROWS.flatMap((row) =>
  EMPTY_STOP_KEYS.map(
    ([label, fragment, message, refusal]) =>
      [`${row.name} on ${label}`, { ...row, fragment, message, refusal }] as const,
  ),
);

const presentStateOf = (dir: string, files: ReadonlyArray<string>): ReadonlyArray<string> =>
  files.filter((file) => existsSync(path.join(dir, '.git', file)));

describe.skipIf(!GIT_AVAILABLE)(
  'Given a malformed status-class key, When a pick or revert stops empty',
  () => {
    it.each(EMPTY_STOP_CASES)(
      'Then %s refuses in git and in tsgit over the same stop state',
      async (_name, row) => {
        // Arrange
        const { theirs, ours } = await twin(`empty-${slugOf(_name)}`, row.fragment, row.prepare);

        // Act
        const expected = runTheirs(theirs, row.args);
        const data = await refusalOf(ours, row.run);

        // Assert
        expect(expected.exitCode).toBe(1);
        expect(expected.stderr).toContain(row.message);
        expect(data).toMatchObject(row.refusal);
        expect(presentStateOf(ours, row.stateFiles)).toEqual(
          presentStateOf(theirs, row.stateFiles),
        );
      },
      SETUP_TIMEOUT,
    );
  },
);

/** `main` moves on after its clashing edit, so reverting that edit conflicts with the later one. */
const plantClashThenLater = (dir: string): void => {
  plantClash(dir);
  commitEdit(dir, 'a', 'later\n');
};

interface ConflictStopRow {
  readonly name: string;
  readonly prepare: (dir: string) => void;
  readonly args: ReadonlyArray<string>;
  readonly run: (repo: Repository) => Promise<{ readonly kind: string }>;
  /** The stop-state files whose presence git and tsgit must agree on. */
  readonly stateFiles: ReadonlyArray<string>;
}

const CONFLICT_STOP_ROWS: ReadonlyArray<ConflictStopRow> = [
  {
    name: 'cherry-pick of a clashing commit',
    prepare: plantClash,
    args: ['cherry-pick', 'clash'],
    run: (r) => r.cherryPick.run({ commits: ['clash'] }),
    stateFiles: ['CHERRY_PICK_HEAD', 'MERGE_MSG', 'AUTO_MERGE'],
  },
  {
    name: 'revert of a clashing commit',
    prepare: plantClashThenLater,
    args: ['revert', '--no-edit', 'HEAD~1'],
    run: (r) => r.revert.run({ commits: ['HEAD~1'] }),
    stateFiles: ['REVERT_HEAD', 'MERGE_MSG', 'AUTO_MERGE'],
  },
];

const CONFLICT_STOP_CASES = CONFLICT_STOP_ROWS.flatMap((row) =>
  EMPTY_STOP_KEYS.map(
    ([label, fragment]) => [`${row.name} on ${label}`, { ...row, fragment }] as const,
  ),
);

const resultOf = async (
  dir: string,
  run: (repo: Repository) => Promise<{ readonly kind: string }>,
): Promise<{ readonly kind: string }> => {
  const repo = await openRepository({ cwd: dir });
  try {
    return await run(repo);
  } finally {
    await repo.dispose();
  }
};

describe.skipIf(!GIT_AVAILABLE)(
  'Given a malformed status-class key, When a pick or revert stops on a conflict',
  () => {
    it.each(CONFLICT_STOP_CASES)(
      'Then %s stops in git and in tsgit over the same stop state',
      async (_name, row) => {
        // Arrange
        const { theirs, ours } = await twin(`clash-${slugOf(_name)}`, row.fragment, row.prepare);

        // Act
        const expected = runTheirs(theirs, row.args);
        const result = await resultOf(ours, row.run);

        // Assert
        expect(expected.exitCode).toBe(1);
        expect(result.kind).toBe('conflict');
        expect(presentStateOf(ours, row.stateFiles)).toEqual(
          presentStateOf(theirs, row.stateFiles),
        );
        expect(git(ours, 'ls-files', '-s')).toBe(git(theirs, 'ls-files', '-s'));
      },
      SETUP_TIMEOUT,
    );
  },
);

const BREAK_EDITOR = { GIT_SEQUENCE_EDITOR: 'echo break >' };

describe.skipIf(!GIT_AVAILABLE)('Given a malformed key, When an interactive rebase starts', () => {
  it.each([
    ['diff.foo.binary', DRV, DRV_REFUSAL],
    ['diff.renames', REN, undefined],
  ] as const)(
    'Then %s answers the same in git and in tsgit',
    async (label, fragment, refusal) => {
      // Arrange
      const { theirs, ours } = await twin(`seq-interactive-${label}`, fragment);
      const tip = git(ours, 'rev-parse', 'main').trim();

      // Act
      const expected = tryRunGitWithExit(['-C', theirs, 'rebase', '-i', 'main~1'], {
        env: { ...datedEnv(), ...BREAK_EDITOR },
      });
      const data = await refusalOf(ours, (r) =>
        r.rebase.run({ upstream: 'main~1', interactive: [{ action: 'pick', oid: tip }] }),
      );

      // Assert
      expect(expected.exitCode).toBe(refusal === undefined ? 0 : GIT_FATAL_EXIT);
      if (refusal === undefined) return expect(data).toBeUndefined();
      expect(expected.stderr).toContain(refusal.key);
      expect(data).toMatchObject(refusal);
    },
    SETUP_TIMEOUT,
  );
});

describe.skipIf(!GIT_AVAILABLE)(
  'Given a bare repository with a malformed key, When cherry-pick runs',
  () => {
    it.each([
      ['core.ignorecase', IC],
      ['diff.foo.binary', DRV],
      ['diff.renames', REN],
    ] as const)(
      'Then %s needs a work tree in git and in tsgit',
      async (label, fragment) => {
        // Arrange
        const fixture = await buildFixture(`cp-bare-${label}`);
        const theirs = `${fixture}-origin`;
        const ours = `${fixture}-bare-ours`;
        createdDirs.push(ours);
        await cp(theirs, ours, { recursive: true });
        await appendFile(path.join(theirs, 'config'), fragment);
        await appendFile(path.join(ours, 'config'), fragment);

        // Act
        const expected = runTheirs(theirs, ['cherry-pick', 'main']);
        const data = await refusalOf(ours, (r) => r.cherryPick.run({ commits: ['main'] }));

        // Assert
        expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
        expect(expected.stderr).toContain(WORK_TREE_REFUSAL);
        expect(data).toMatchObject({ code: 'WORK_TREE_REQUIRED', operation: 'cherry-pick' });
      },
      SETUP_TIMEOUT,
    );
  },
);

const SUBMODULE_PATH = 's';

const dirtyTree = (dir: string): void => {
  writeFileSync(path.join(dir, 'a'), '1\n2\n3\n4\n');
};

const stashed = (dir: string): void => {
  dirtyTree(dir);
  gitStep(dir, 'stash', 'push');
};

const addSubmodule = async (dir: string): Promise<void> => {
  const source = await mkdtemp(path.join(os.tmpdir(), 'tsgit-ddc-sub-'));
  createdDirs.push(source);
  git(source, 'init', '-q', '-b', 'main');
  await commitFile(source, 'inner', 'inner\n');
  gitStep(
    dir,
    '-c',
    'protocol.file.allow=always',
    'submodule',
    'add',
    '-q',
    source,
    SUBMODULE_PATH,
  );
  gitStep(dir, 'commit', '-q', '-m', 'add submodule');
};

/** How the submodule stands once added: checked out and active, or one of the shapes git reads no diff config at. */
type SubmoduleShape =
  | 'populated'
  | 'unpopulated'
  | 'inactive'
  | 'deactivated'
  | 'not-a-repository'
  | 'url-less under a pattern naming it'
  | 'url-less under a pattern missing it'
  | 'url-less under a dotted pattern'
  | 'url-less under a glob ending in /'
  | 'valueless pattern beside its url';

const SUBMODULE_SECTION = `submodule.${SUBMODULE_PATH}`;

const VALUELESS_ACTIVE_PATHSPEC = '[submodule]\n\tactive\n';

/** Drops the url so only the `submodule.active` pathspec decides. */
const urlLessUnder =
  (pattern: string) =>
  async (dir: string): Promise<void> => {
    gitStep(dir, 'config', '--remove-section', SUBMODULE_SECTION);
    gitStep(dir, 'config', 'submodule.active', pattern);
  };

const SHAPE_STEPS: Readonly<Record<SubmoduleShape, (dir: string) => Promise<void>>> = {
  populated: async () => {},
  unpopulated: async (dir) => gitStep(dir, 'submodule', 'deinit', '-q', '-f', SUBMODULE_PATH),
  inactive: async (dir) => gitStep(dir, 'config', '--remove-section', SUBMODULE_SECTION),
  deactivated: async (dir) => gitStep(dir, 'config', `${SUBMODULE_SECTION}.active`, 'false'),
  'not-a-repository': async (dir) => {
    const dotGit = path.join(dir, SUBMODULE_PATH, '.git');
    await rm(dotGit);
    await mkdir(dotGit);
  },
  'url-less under a pattern naming it': urlLessUnder(SUBMODULE_PATH),
  'url-less under a pattern missing it': urlLessUnder('zz'),
  'url-less under a dotted pattern': urlLessUnder(`./${SUBMODULE_PATH}`),
  'url-less under a glob ending in /': urlLessUnder(`${SUBMODULE_PATH}*/`),
  'valueless pattern beside its url': async (dir) =>
    appendFile(path.join(dir, '.git', 'config'), VALUELESS_ACTIVE_PATHSPEC),
};

/** `twin` prepares synchronously, so the submodule is built before the copy. */
const twinPreparedBy = async (
  slug: string,
  fragment: string,
  step: (dir: string) => Promise<void>,
): Promise<Twin> => {
  const theirs = await buildFixture(slug);
  await addSubmodule(theirs);
  await step(theirs);
  const ours = `${theirs}-ours`;
  createdDirs.push(ours);
  await cp(theirs, ours, { recursive: true });
  await appendFile(path.join(theirs, '.git', 'config'), fragment);
  await appendFile(path.join(ours, '.git', 'config'), fragment);
  return { theirs, ours };
};

const twinWithSubmodule = (slug: string, fragment: string, shape: SubmoduleShape): Promise<Twin> =>
  twinPreparedBy(slug, fragment, SHAPE_STEPS[shape]);

const stashRow = (
  name: string,
  fragment: string,
  prepare: ((dir: string) => void) | undefined,
  args: ReadonlyArray<string>,
  run: (repo: Repository) => Promise<unknown>,
  refusal?: SequencerRow['refusal'],
): SequencerRow => ({
  name,
  fragment,
  ...(prepare === undefined ? {} : { prepare }),
  args,
  run,
  ...(refusal === undefined ? {} : { refusal }),
});

/** apply and pop run a merge that reads `diff.renames`; push and drop never do. */
const STASH_VERBS = [
  ['stash push', dirtyTree, ['stash', 'push'], (r: Repository) => r.stash.push(), undefined],
  ['stash apply', stashed, ['stash', 'apply'], (r: Repository) => r.stash.apply(), REN_REFUSAL],
  ['stash pop', stashed, ['stash', 'pop'], (r: Repository) => r.stash.pop(), REN_REFUSAL],
  ['stash drop', stashed, ['stash', 'drop'], (r: Repository) => r.stash.drop(), undefined],
] as const;

const STASH_ROWS: ReadonlyArray<SequencerRow> = [
  ...STASH_VERBS.flatMap(([verb, prepare, args, run, renamesRefusal]) => [
    stashRow(`${verb} on diff.foo.binary`, DRV, prepare, args, run, DRV_REFUSAL),
    stashRow(`${verb} on diff.renames`, REN, prepare, args, run, renamesRefusal),
  ]),
  stashRow(
    'stash push on diff.renamelimit',
    RENAME_LIMIT,
    dirtyTree,
    ['stash', 'push'],
    (r) => r.stash.push(),
    LIMIT_REFUSAL,
  ),
  stashRow('stash list without a stash on diff.renames', REN, undefined, ['stash', 'list'], (r) =>
    r.stash.list(),
  ),
  stashRow(
    'stash list without a stash on diff.foo.binary',
    DRV,
    undefined,
    ['stash', 'list'],
    (r) => r.stash.list(),
    DRV_REFUSAL,
  ),
  stashRow(
    'stash list with a stash on diff.renames',
    REN,
    stashed,
    ['stash', 'list'],
    (r) => r.stash.list(),
    REN_REFUSAL,
  ),
  stashRow(
    'stash list with a stash on diff.renames then diff.foo.binary',
    `${REN}${DRV}`,
    stashed,
    ['stash', 'list'],
    (r) => r.stash.list(),
    DRV_REFUSAL,
  ),
];

describe.skipIf(!GIT_AVAILABLE)('Given a malformed key, When a stash verb runs', () => {
  it.each(STASH_ROWS.map((row) => [row.name, row] as const))(
    'Then %s answers the same in git and in tsgit',
    async (_name, row) => {
      // Arrange
      const { theirs, ours } = await twin(`stash-${slugOf(row.name)}`, row.fragment, row.prepare);

      // Act
      const expected = runTheirs(theirs, row.args);
      const data = await refusalOf(ours, row.run);

      // Assert
      expect(expected.exitCode).toBe(row.refusal === undefined ? 0 : GIT_FATAL_EXIT);
      if (row.refusal === undefined) return expect(data).toBeUndefined();
      expect(expected.stderr).toContain(row.refusal.key);
      expect(data).toMatchObject(row.refusal);
    },
    SETUP_TIMEOUT,
  );
});

describe.skipIf(!GIT_AVAILABLE)(
  'Given a bare repository with core.ignorecase malformed, When stash list runs',
  () => {
    it(
      'Then it needs a work tree in git and in tsgit',
      async () => {
        // Arrange
        const fixture = await buildFixture('stash-bare');
        const theirs = `${fixture}-origin`;
        const ours = `${fixture}-bare-ours`;
        createdDirs.push(ours);
        await cp(theirs, ours, { recursive: true });
        await appendFile(path.join(theirs, 'config'), IC);
        await appendFile(path.join(ours, 'config'), IC);

        // Act
        const expected = runTheirs(theirs, ['stash', 'list']);
        const data = await refusalOf(ours, (r) => r.stash.list());

        // Assert
        expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
        expect(expected.stderr).toContain(WORK_TREE_REFUSAL);
        expect(data).toMatchObject({ code: 'WORK_TREE_REQUIRED', operation: 'stash list' });
      },
      SETUP_TIMEOUT,
    );
  },
);

const addActivePatterns = (dir: string, patterns: ReadonlyArray<string>): void => {
  for (const pattern of patterns) gitStep(dir, 'config', '--add', 'submodule.active', pattern);
};

/** Keeps the url but drops `submodule.<name>.active`, so the patterns are judged. */
const urlUnder =
  (...patterns: ReadonlyArray<string>) =>
  async (dir: string): Promise<void> => {
    gitStep(dir, 'config', '--unset', `${SUBMODULE_SECTION}.active`);
    addActivePatterns(dir, patterns);
  };

const urlLessUnderAll =
  (...patterns: ReadonlyArray<string>) =>
  async (dir: string): Promise<void> => {
    gitStep(dir, 'config', '--remove-section', SUBMODULE_SECTION);
    addActivePatterns(dir, patterns);
  };

/** `submodule.<name>.active` stays set, so git never parses the patterns. */
const ownActiveOver =
  (...patterns: ReadonlyArray<string>) =>
  async (dir: string): Promise<void> =>
    addActivePatterns(dir, patterns);

const unpopulatedUnder =
  (...patterns: ReadonlyArray<string>) =>
  async (dir: string): Promise<void> => {
    gitStep(dir, 'submodule', 'deinit', '-q', '-f', SUBMODULE_PATH);
    addActivePatterns(dir, patterns);
  };

const OUTSIDE = (pattern: string) =>
  ({
    stderr: `${pattern}: '${pattern}' is outside repository at`,
    data: { code: 'PATHSPEC_OUTSIDE_REPO', path: pattern },
  }) as const;
const EMPTY = {
  stderr:
    'empty string is not a valid pathspec. please use . instead if you meant to match all paths',
  data: { code: 'EMPTY_PATHSPEC' },
} as const;
const DRV_DEATH = {
  stderr: `bad boolean config value 'maybe' for '${DRV_KEY}'`,
  data: DRV_REFUSAL,
} as const;

interface PatternRow {
  readonly name: string;
  readonly step: (dir: string) => Promise<void>;
  readonly fragment: string;
  readonly refusal?: { readonly stderr: string; readonly data: Record<string, unknown> };
}

const patternRow = (
  name: string,
  step: PatternRow['step'],
  fragment: string,
  refusal?: PatternRow['refusal'],
): PatternRow => ({ name, step, fragment, ...(refusal === undefined ? {} : { refusal }) });

const PATTERN_ROWS: ReadonlyArray<PatternRow> = [
  patternRow('a pattern climbing above the work tree', urlUnder('../x'), '', OUTSIDE('../x')),
  patternRow('the parent directory as a pattern', urlUnder('..'), '', OUTSIDE('..')),
  patternRow(
    'a pattern climbing out through the submodule',
    urlUnder(`${SUBMODULE_PATH}/../..`),
    '',
    OUTSIDE(`${SUBMODULE_PATH}/../..`),
  ),
  patternRow(
    'an absolute pattern',
    urlUnder(`/${SUBMODULE_PATH}`),
    '',
    OUTSIDE(`/${SUBMODULE_PATH}`),
  ),
  patternRow('an empty pattern', urlUnder(''), '', EMPTY),
  patternRow('an empty pattern after an outside one', urlUnder('../x', ''), '', EMPTY),
  patternRow(
    'an outside pattern after one naming the submodule',
    urlUnder(SUBMODULE_PATH, '../x'),
    '',
    OUTSIDE('../x'),
  ),
  patternRow('two outside patterns', urlUnder('../x', '../y'), '', OUTSIDE('../x')),
  patternRow(
    'a url-less submodule under an outside pattern',
    urlLessUnderAll('../x'),
    '',
    OUTSIDE('../x'),
  ),
  patternRow(
    'an unpopulated submodule under an outside pattern',
    unpopulatedUnder('../x'),
    '',
    OUTSIDE('../x'),
  ),
  patternRow('an unpopulated submodule under an empty pattern', unpopulatedUnder(''), '', EMPTY),
  patternRow('an outside pattern on diff.foo.binary', urlUnder('../x'), DRV, OUTSIDE('../x')),
  patternRow('an empty pattern on diff.foo.binary', urlUnder(''), DRV, EMPTY),
  patternRow('an outside pattern under its own active', ownActiveOver('../x'), ''),
  patternRow('an empty pattern under its own active', ownActiveOver(''), ''),
  patternRow(
    'an outside pattern under its own active on diff.foo.binary',
    ownActiveOver('../x'),
    DRV,
    DRV_DEATH,
  ),
  patternRow(
    'a url-less submodule named beside its leading-! spelling on diff.foo.binary',
    urlLessUnderAll(SUBMODULE_PATH, `!${SUBMODULE_PATH}`),
    DRV,
    DRV_DEATH,
  ),
  patternRow(
    'a url-less submodule under its leading-! spelling on diff.foo.binary',
    urlLessUnderAll(`!${SUBMODULE_PATH}`),
    DRV,
  ),
];

describe.skipIf(!GIT_AVAILABLE)(
  'Given a submodule.active pattern, When submodule status runs',
  () => {
    it.each(PATTERN_ROWS.map((row) => [row.name, row] as const))(
      'Then %s answers the same in git and in tsgit',
      async (_name, row) => {
        // Arrange
        const { theirs, ours } = await twinPreparedBy(
          `submodule-pattern-${slugOf(row.name)}`,
          row.fragment,
          row.step,
        );

        // Act
        const expected = runTheirs(theirs, ['submodule', 'status']);
        const data = await refusalOf(ours, (r) => r.submodule.list());

        // Assert
        expect(expected.exitCode).toBe(row.refusal === undefined ? 0 : GIT_FATAL_EXIT);
        if (row.refusal === undefined) return expect(data).toBeUndefined();
        expect(expected.stderr).toContain(row.refusal.stderr);
        expect(data).toMatchObject(row.refusal.data);
      },
      SETUP_TIMEOUT,
    );
  },
);

/** An absolute pattern spelt from one side's own work tree, so each side judges its own. */
interface AbsolutePatternRow {
  readonly name: string;
  readonly pattern: (dir: string) => string;
  readonly active: boolean;
}

const ALIAS_SUFFIX = '-alias';
const INNER_LINK = 'link';

/** Each side gets a symlink beside its work tree and one inside it, both leading to the work tree. */
const linkWorkTree = async (dir: string): Promise<void> => {
  await symlink(dir, `${dir}${ALIAS_SUFFIX}`);
  createdDirs.push(`${dir}${ALIAS_SUFFIX}`);
  await symlink(dir, path.join(dir, INNER_LINK));
};

const ABSOLUTE_PATTERN_ROWS: ReadonlyArray<AbsolutePatternRow> = [
  {
    name: 'the submodule below the work tree',
    pattern: (dir) => `${dir}/${SUBMODULE_PATH}`,
    active: true,
  },
  {
    name: 'the submodule below the real work tree',
    pattern: (dir) => `${realpathSync(dir)}/${SUBMODULE_PATH}`,
    active: true,
  },
  { name: 'the work tree', pattern: (dir) => dir, active: true },
  { name: 'the work tree with a trailing slash', pattern: (dir) => `${dir}/`, active: true },
  {
    name: 'the submodule below a symlink to the work tree',
    pattern: (dir) => `${dir}${ALIAS_SUFFIX}/${SUBMODULE_PATH}`,
    active: true,
  },
  {
    name: 'the submodule below a symlink inside the work tree',
    pattern: (dir) => `${dir}/${INNER_LINK}/${SUBMODULE_PATH}`,
    active: false,
  },
  { name: 'another path below the work tree', pattern: (dir) => `${dir}/zz`, active: false },
];

const ABSOLUTE_OUTSIDE_ROWS: ReadonlyArray<Omit<AbsolutePatternRow, 'active'>> = [
  { name: 'the work tree parent', pattern: (dir) => `${dir}/..` },
  { name: 'a sibling extending the work tree name', pattern: (dir) => `${dir}x` },
];

const absolutePatternTwin = async (
  slug: string,
  row: Omit<AbsolutePatternRow, 'active'>,
): Promise<Twin> => {
  const twinned = await twinPreparedBy(slug, DRV, urlLessUnderAll());
  for (const dir of [twinned.theirs, twinned.ours]) {
    await linkWorkTree(dir);
    addActivePatterns(dir, [row.pattern(dir)]);
  }
  return twinned;
};

// git for Windows reads a drive-letter path as absolute, which the pattern placement does not.
describe.skipIf(!GIT_AVAILABLE || process.platform === 'win32')(
  'Given an absolute submodule.active pattern on diff.foo.binary, When submodule status runs',
  () => {
    it.each(ABSOLUTE_PATTERN_ROWS.map((row) => [row.name, row] as const))(
      'Then naming %s judges the submodule as git does',
      async (_name, row) => {
        // Arrange
        const { theirs, ours } = await absolutePatternTwin(
          `submodule-absolute-${slugOf(row.name)}`,
          row,
        );

        // Act
        const expected = runTheirs(theirs, ['submodule', 'status']);
        const data = await refusalOf(ours, (r) => r.submodule.list());

        // Assert
        expect(expected.exitCode).toBe(row.active ? GIT_FATAL_EXIT : 0);
        if (!row.active) return expect(data).toBeUndefined();
        expect(expected.stderr).toContain(DRV_DEATH.stderr);
        expect(data).toMatchObject(DRV_DEATH.data);
      },
      SETUP_TIMEOUT,
    );

    it.each(ABSOLUTE_OUTSIDE_ROWS.map((row) => [row.name, row] as const))(
      'Then naming %s refuses on the pattern in git and in tsgit',
      async (_name, row) => {
        // Arrange
        const { theirs, ours } = await absolutePatternTwin(
          `submodule-absolute-${slugOf(row.name)}`,
          row,
        );

        // Act
        const expected = runTheirs(theirs, ['submodule', 'status']);
        const data = await refusalOf(ours, (r) => r.submodule.list());

        // Assert
        expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
        expect(expected.stderr).toContain(OUTSIDE(row.pattern(theirs)).stderr);
        expect(data).toEqual(OUTSIDE(row.pattern(ours)).data);
      },
      SETUP_TIMEOUT,
    );

    it(
      'Then naming a path through a missing directory refuses on that directory in git and in tsgit',
      async () => {
        // Arrange
        const missingBeside = (dir: string): string =>
          `${realpathSync(path.dirname(dir))}/${path.basename(dir)}-missing`;
        const { theirs, ours } = await absolutePatternTwin('submodule-absolute-missing-directory', {
          name: 'a path through a missing directory',
          pattern: (dir) => `${dir}-missing/x/${SUBMODULE_PATH}`,
        });

        // Act
        const expected = runTheirs(theirs, ['submodule', 'status']);
        const data = await refusalOf(ours, (r) => r.submodule.list());

        // Assert
        expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
        expect(expected.stderr).toContain(
          `fatal: Invalid path '${missingBeside(theirs)}': No such file or directory`,
        );
        expect(data).toEqual({ code: 'INVALID_PATH', path: missingBeside(ours) });
      },
      SETUP_TIMEOUT,
    );

    // A case-insensitive filesystem resolves the other spelling, which git still compares verbatim.
    it.skipIf(process.platform !== 'darwin')(
      'Then naming the work tree in another case refuses on the pattern in git and in tsgit',
      async () => {
        // Arrange
        const row = {
          name: 'the work tree in another case',
          pattern: (dir: string) =>
            path.join(path.dirname(dir), path.basename(dir).toUpperCase(), SUBMODULE_PATH),
        };
        const { theirs, ours } = await absolutePatternTwin('submodule-absolute-other-case', row);

        // Act
        const expected = runTheirs(theirs, ['submodule', 'status']);
        const data = await refusalOf(ours, (r) => r.submodule.list());

        // Assert
        expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
        expect(expected.stderr).toContain(OUTSIDE(row.pattern(theirs)).stderr);
        expect(data).toEqual(OUTSIDE(row.pattern(ours)).data);
      },
      SETUP_TIMEOUT,
    );
  },
);

const SUBMODULE_ROWS = [
  ['a populated submodule on diff.foo.binary', 'populated', DRV, DRV_REFUSAL],
  [
    'a populated submodule on diff.foo.binary above core.ignorecase',
    'populated',
    DRV + IC,
    IGNORECASE_REFUSAL,
  ],
  ['a populated submodule on diff.renames', 'populated', REN, undefined],
  ['a populated submodule on diff.renamelimit', 'populated', RENAME_LIMIT, LIMIT_REFUSAL],
  [
    'a registered unpopulated submodule on diff.renamelimit',
    'unpopulated',
    RENAME_LIMIT,
    undefined,
  ],
  ['a populated submodule with no url on diff.foo.binary', 'inactive', DRV, undefined],
  [
    'a populated submodule whose url is set and active is false on diff.foo.binary',
    'deactivated',
    DRV,
    undefined,
  ],
  [
    'an active submodule whose .git directory is no repository on diff.foo.binary',
    'not-a-repository',
    DRV,
    undefined,
  ],
  [
    'a url-less submodule named by submodule.active on diff.foo.binary',
    'url-less under a pattern naming it',
    DRV,
    DRV_REFUSAL,
  ],
  [
    'a url-less submodule missed by submodule.active on diff.foo.binary',
    'url-less under a pattern missing it',
    DRV,
    undefined,
  ],
  [
    'a submodule with a url beside a valueless submodule.active on diff.foo.binary',
    'valueless pattern beside its url',
    DRV,
    DRV_REFUSAL,
  ],
  [
    'a url-less submodule named by a dotted submodule.active on diff.foo.binary',
    'url-less under a dotted pattern',
    DRV,
    DRV_REFUSAL,
  ],
  [
    'a url-less submodule beside a submodule.active glob ending in a slash on diff.foo.binary',
    'url-less under a glob ending in /',
    DRV,
    undefined,
  ],
] as const;

describe.skipIf(!GIT_AVAILABLE)('Given a malformed key, When submodule status runs', () => {
  it.each(SUBMODULE_ROWS)(
    'Then %s answers the same in git and in tsgit',
    async (name, shape, fragment, refusal) => {
      // Arrange
      const { theirs, ours } = await twinWithSubmodule(
        `submodule-${slugOf(name)}`,
        fragment,
        shape,
      );

      // Act
      const expected = runTheirs(theirs, ['submodule', 'status']);
      const data = await refusalOf(ours, (r) => r.submodule.list());

      // Assert
      expect(expected.exitCode).toBe(refusal === undefined ? 0 : GIT_FATAL_EXIT);
      if (refusal === undefined) return expect(data).toBeUndefined();
      expect(expected.stderr).toContain(refusal.key);
      expect(data).toMatchObject(refusal);
    },
    SETUP_TIMEOUT,
  );
});

describe.skipIf(!GIT_AVAILABLE)(
  'Given a malformed driver key and no submodule, When submodule status runs',
  () => {
    it(
      'Then git and tsgit both resolve',
      async () => {
        // Arrange
        const { theirs, ours } = await twin('submodule-none-drv', DRV);

        // Act
        const expected = runTheirs(theirs, ['submodule', 'status']);
        const data = await refusalOf(ours, (r) => r.submodule.list());

        // Assert
        expect(expected.exitCode).toBe(0);
        expect(data).toBeUndefined();
      },
      SETUP_TIMEOUT,
    );
  },
);

const NONE_ROWS = [
  ['add', ['add', 'a'], (r: Repository) => r.add(['a'])],
  ['reset', ['reset', 'HEAD'], (r: Repository) => r.reset({ mode: 'mixed', rev: 'HEAD' })],
  ['checkout of a branch', ['checkout', 'side'], (r: Repository) => r.checkout({ rev: 'side' })],
  ['branch create', ['branch', 'topic'], (r: Repository) => r.branch.create({ name: 'topic' })],
  ['rev-parse', ['rev-parse', 'HEAD'], (r: Repository) => r.revParse('HEAD')],
  ['rev-list', ['rev-list', 'HEAD'], (r: Repository) => r.revList({ wants: ['HEAD'] })],
  ['rm', ['rm', 'a'], (r: Repository) => r.rm(['a'])],
  ['mv', ['mv', 'a', 'z'], (r: Repository) => r.mv(['a'], 'z')],
] as const;

describe.skipIf(!GIT_AVAILABLE)('Given a malformed driver key, When a none-class verb runs', () => {
  it.each(NONE_ROWS)(
    'Then %s resolves in git and in tsgit',
    async (name, args, run) => {
      // Arrange
      const { theirs, ours } = await twin(`none-drv-${slugOf(name)}`, DRV);

      // Act
      const expected = runTheirs(theirs, args);
      const data = await refusalOf(ours, run);

      // Assert
      expect(expected.exitCode).toBe(0);
      expect(data).toBeUndefined();
    },
    SETUP_TIMEOUT,
  );
});

const CHECKOUT_MODES = [
  ['checkout of a branch', ['checkout', 'side'], (r: Repository) => r.checkout({ rev: 'side' })],
  [
    'checkout -b',
    ['checkout', '-b', 'nb'],
    (r: Repository) => r.checkout({ createBranch: { name: 'nb' } }),
  ],
  ['checkout -- a', ['checkout', '--', 'a'], (r: Repository) => r.checkout({ paths: ['a'] })],
  ['switch', ['switch', 'side'], (r: Repository) => r.checkout({ rev: 'side' })],
  ['restore', ['restore', 'a'], (r: Repository) => r.checkout({ paths: ['a'] })],
] as const;

const IGNORE_SUBMODULES_VALUELESS = '[diff]\n\tignoreSubmodules\n';
const GUESS_MAYBE = '[checkout]\n\tguess = maybe\n';
const LOWERED_IGNORE_SUBMODULES = 'diff.ignoresubmodules';

const CHECKOUT_KEYS = [
  [
    'diff.ignoreSubmodules = bogus',
    IGNORE_SUBMODULES_BOGUS,
    'bad --ignore-submodules argument: bogus',
    { code: 'CONFIG_INVALID_ENUM_VALUE', key: LOWERED_IGNORE_SUBMODULES },
  ],
  [
    'a valueless diff.ignoreSubmodules',
    IGNORE_SUBMODULES_VALUELESS,
    `missing value for '${LOWERED_IGNORE_SUBMODULES}'`,
    { code: 'CONFIG_MISSING_VALUE', key: LOWERED_IGNORE_SUBMODULES },
  ],
  [
    'diff.ignoreSubmodules above checkout.guess',
    IGNORE_SUBMODULES_BOGUS + GUESS_MAYBE,
    'bad --ignore-submodules argument: bogus',
    { code: 'CONFIG_INVALID_ENUM_VALUE', key: LOWERED_IGNORE_SUBMODULES },
  ],
  [
    'diff.ignoreSubmodules below checkout.guess',
    GUESS_MAYBE + IGNORE_SUBMODULES_BOGUS,
    "bad boolean config value 'maybe' for 'checkout.guess'",
    { code: BAD_BOOLEAN, key: 'checkout.guess' },
  ],
  [
    'diff.ignoreSubmodules above core.ignorecase',
    IGNORE_SUBMODULES_BOGUS + IC,
    'bad --ignore-submodules argument: bogus',
    { code: 'CONFIG_INVALID_ENUM_VALUE', key: LOWERED_IGNORE_SUBMODULES },
  ],
  [
    'diff.ignoreSubmodules below core.ignorecase',
    IC + IGNORE_SUBMODULES_BOGUS,
    `bad boolean config value 'maybe' for '${IC_KEY}'`,
    IGNORECASE_REFUSAL,
  ],
] as const;

const CHECKOUT_CASES = CHECKOUT_MODES.flatMap(([mode, args, run]) =>
  CHECKOUT_KEYS.map(
    ([label, fragment, message, refusal]) =>
      [`${mode} on ${label}`, { args, run, fragment, message, refusal }] as const,
  ),
);

describe.skipIf(!GIT_AVAILABLE)(
  'Given a malformed diff.ignoreSubmodules, When checkout, switch or restore runs',
  () => {
    it.each(CHECKOUT_CASES)(
      'Then %s refuses in git and in tsgit',
      async (name, row) => {
        // Arrange
        const { theirs, ours } = await twin(`checkout-${slugOf(name)}`, row.fragment);

        // Act
        const expected = runTheirs(theirs, row.args);
        const data = await refusalOf(ours, row.run);

        // Assert
        expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
        expect(expected.stderr).toContain(row.message);
        expect(data).toMatchObject(row.refusal);
      },
      SETUP_TIMEOUT,
    );
  },
);

const FILE_PROTOCOL = ['-c', 'protocol.file.allow=always'] as const;

const sourceRepo = async (): Promise<string> => {
  const source = await mkdtemp(path.join(os.tmpdir(), 'tsgit-ddc-src-'));
  createdDirs.push(source);
  git(source, 'init', '-q', '-b', 'main');
  await commitFile(source, 'inner', 'inner\n');
  return source;
};

const addSubmoduleAt = (dir: string, source: string, at: string): void => {
  gitStep(dir, ...FILE_PROTOCOL, 'submodule', 'add', '-q', source, at);
  gitStep(dir, 'commit', '-q', '-m', `add ${at}`);
};

/** Copy the prepared `theirs` so git and tsgit never see each other's writes. */
const twinOf = async (theirs: string): Promise<Twin> => {
  const ours = `${theirs}-ours`;
  createdDirs.push(ours);
  await cp(theirs, ours, { recursive: true });
  return { theirs, ours };
};

/** `s1` is populated; HEAD records `s2` at a blob of its own store, so recursing into `s2` fails. */
const populatedThenUnreadable = async (slug: string): Promise<Twin> => {
  const theirs = await buildFixture(slug);
  const source = await sourceRepo();
  addSubmoduleAt(theirs, source, 's1');
  addSubmoduleAt(theirs, source, 's2');
  const blobFile = path.join(theirs, 'not a commit');
  writeFileSync(blobFile, 'not a commit\n');
  const blob = git(path.join(theirs, 's2'), 'hash-object', '-w', blobFile).trim();
  gitStep(theirs, 'update-index', '--cacheinfo', `160000,${blob},s2`);
  gitStep(theirs, 'commit', '-q', '-m', 'record a blob');
  return twinOf(theirs);
};

describe.skipIf(!GIT_AVAILABLE)(
  'Given a populated submodule ahead of one the walk cannot recurse into, When submodule status --recursive runs',
  () => {
    it(
      'Then a malformed diff.renamelimit is refused first in git and in tsgit',
      async () => {
        // Arrange
        const { theirs, ours } = await populatedThenUnreadable('submodule-walk-order');
        for (const dir of [theirs, ours])
          await appendFile(path.join(dir, '.git', 'config'), RENAME_LIMIT);

        // Act
        const expected = runTheirs(theirs, ['submodule', 'status', '--recursive']);
        const data = await refusalOf(ours, (r) => r.submodule.list({ recursive: true }));

        // Assert
        expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
        expect(expected.stderr).toContain(RENAME_LIMIT_KEY);
        expect(data).toMatchObject(LIMIT_REFUSAL);
      },
      SETUP_TIMEOUT,
    );
  },
);

const NESTED_TEXTCONV = '[diff "x"]\n\ttextconv\n';

const NESTED_PATH = 'nested';

/** `sub` carries its own submodule `nested`; returns the superproject and `sub`'s config file. */
const nestedFixture = async (
  slug: string,
  nested: 'populated' | 'unpopulated',
): Promise<{ readonly theirs: string; readonly subConfig: string }> => {
  const theirs = await buildFixture(slug);
  const middle = await sourceRepo();
  addSubmoduleAt(middle, await sourceRepo(), NESTED_PATH);
  addSubmoduleAt(theirs, middle, 'sub');
  if (nested === 'populated') {
    gitStep(theirs, ...FILE_PROTOCOL, 'submodule', 'update', '-q', '--init', '--recursive');
  }
  return { theirs, subConfig: path.join(theirs, '.git', 'modules', 'sub', 'config') };
};

/** `sub`'s own config has a valueless driver key. */
const nestedSubmodule = async (
  slug: string,
  nested: 'populated' | 'unpopulated',
): Promise<Twin> => {
  const { theirs, subConfig } = await nestedFixture(slug, nested);
  await appendFile(subConfig, NESTED_TEXTCONV);
  return twinOf(theirs);
};

/** `sub`'s config drops `nested`'s url, lets `pattern` decide it, and has a malformed driver key. */
const nestedUnderActivePattern = async (slug: string, pattern: string): Promise<Twin> => {
  const { theirs, subConfig } = await nestedFixture(slug, 'populated');
  gitStep(path.join(theirs, 'sub'), 'config', '--remove-section', `submodule.${NESTED_PATH}`);
  await appendFile(subConfig, `[submodule]\n\tactive = ${pattern}\n${DRV}`);
  return twinOf(theirs);
};

/**
 * `sub`'s config drops `nested`'s url and lets an absolute pattern spelt from each side decide
 * it, beside a malformed driver key that `sub` reads only once `nested` is active.
 */
const nestedUnderAbsolutePattern = async (
  slug: string,
  pattern: (dir: string) => string,
): Promise<Twin> => {
  const { theirs } = await nestedFixture(slug, 'populated');
  gitStep(path.join(theirs, 'sub'), 'config', '--remove-section', `submodule.${NESTED_PATH}`);
  const twinned = await twinOf(theirs);
  for (const dir of [twinned.theirs, twinned.ours]) {
    const subConfig = path.join(dir, '.git', 'modules', 'sub', 'config');
    await appendFile(subConfig, `[submodule]\n\tactive = ${pattern(dir)}\n${DRV}`);
  }
  return twinned;
};

/** A nested-fixture superproject whose `sub` git does not recurse into, its absorbed repository kept. */
const UNREACHED_SUBMODULES: ReadonlyArray<readonly [string, (dir: string) => void]> = [
  ['deactivated', (dir) => gitStep(dir, 'config', 'submodule.sub.active', 'false')],
  [
    'unpopulated',
    (dir) => {
      gitStep(dir, 'submodule', 'deinit', '-q', '-f', 'sub');
      gitStep(dir, 'config', 'submodule.sub.active', 'true');
    },
  ],
];

/** The path column of each `submodule status` line (`<flag><oid> <path>[ (<describe>)]`). */
const statusPaths = (stdout: string): ReadonlyArray<string> =>
  stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => line.slice(1).split(' ')[1] as string);

describe.skipIf(!GIT_AVAILABLE)(
  'Given a submodule whose own config is malformed, When submodule status --recursive runs',
  () => {
    it(
      'Then a populated nested submodule refuses on that config in git and in tsgit',
      async () => {
        // Arrange
        const { theirs, ours } = await nestedSubmodule('submodule-nested-populated', 'populated');

        // Act
        const expected = runTheirs(theirs, ['submodule', 'status', '--recursive']);
        const data = await refusalOf(ours, (r) => r.submodule.list({ recursive: true }));

        // Assert
        expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
        expect(expected.stderr).toContain("bad config variable 'diff.x.textconv'");
        expect(expected.stderr).toContain("failed to recurse into submodule 'sub'");
        expect(data).toMatchObject({ code: 'CONFIG_MISSING_VALUE', key: 'diff.x.textconv' });
      },
      SETUP_TIMEOUT,
    );

    it(
      'Then a nested submodule its own submodule.active names refuses on that config in git and in tsgit',
      async () => {
        // Arrange
        const { theirs, ours } = await nestedUnderActivePattern(
          'submodule-nested-active-pattern',
          NESTED_PATH,
        );

        // Act
        const expected = runTheirs(theirs, ['submodule', 'status', '--recursive']);
        const data = await refusalOf(ours, (r) => r.submodule.list({ recursive: true }));

        // Assert
        expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
        expect(expected.stderr).toContain(`bad boolean config value 'maybe' for '${DRV_KEY}'`);
        expect(expected.stderr).toContain("failed to recurse into submodule 'sub'");
        expect(data).toMatchObject(DRV_REFUSAL);
      },
      SETUP_TIMEOUT,
    );

    it(
      'Then a nested submodule its own submodule.active misses by the superproject path resolves in git and in tsgit',
      async () => {
        // Arrange
        const { theirs, ours } = await nestedUnderActivePattern(
          'submodule-nested-superproject-pattern',
          `sub/${NESTED_PATH}`,
        );

        // Act
        const expected = runTheirs(theirs, ['submodule', 'status', '--recursive']);
        const data = await refusalOf(ours, (r) => r.submodule.list({ recursive: true }));

        // Assert
        expect(expected.exitCode).toBe(0);
        expect(data).toBeUndefined();
      },
      SETUP_TIMEOUT,
    );

    it(
      'Then a nested submodule under an absolute pattern below its owner judges it active in git and in tsgit',
      async () => {
        // Arrange
        const { theirs, ours } = await nestedUnderAbsolutePattern(
          'submodule-nested-absolute-inside',
          (dir) => path.join(dir, 'sub', NESTED_PATH),
        );

        // Act
        const expected = runTheirs(theirs, ['submodule', 'status', '--recursive']);
        const data = await refusalOf(ours, (r) => r.submodule.list({ recursive: true }));

        // Assert
        expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
        expect(expected.stderr).toContain(DRV_DEATH.stderr);
        expect(data).toMatchObject(DRV_DEATH.data);
      },
      SETUP_TIMEOUT,
    );

    it(
      'Then a nested submodule under an absolute pattern below the superproject only refuses on the pattern in git and in tsgit',
      async () => {
        // Arrange
        const pattern = (dir: string) => path.join(dir, NESTED_PATH);
        const { theirs, ours } = await nestedUnderAbsolutePattern(
          'submodule-nested-absolute-outside',
          pattern,
        );

        // Act
        const expected = runTheirs(theirs, ['submodule', 'status', '--recursive']);
        const data = await refusalOf(ours, (r) => r.submodule.list({ recursive: true }));

        // Assert
        expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
        expect(expected.stderr).toContain(OUTSIDE(pattern(theirs)).stderr);
        expect(expected.stderr).toContain("failed to recurse into submodule 'sub'");
        expect(data).toEqual(OUTSIDE(pattern(ours)).data);
      },
      SETUP_TIMEOUT,
    );

    it(
      'Then a nested submodule under an outside pattern of its own config refuses on the pattern in git and in tsgit',
      async () => {
        // Arrange
        const { theirs, ours } = await nestedUnderActivePattern(
          'submodule-nested-outside-pattern',
          '../x',
        );

        // Act
        const expected = runTheirs(theirs, ['submodule', 'status', '--recursive']);
        const data = await refusalOf(ours, (r) => r.submodule.list({ recursive: true }));

        // Assert
        expect(expected.exitCode).toBe(GIT_FATAL_EXIT);
        expect(expected.stderr).toContain(OUTSIDE('../x').stderr);
        expect(expected.stderr).toContain("failed to recurse into submodule 'sub'");
        expect(data).toEqual(OUTSIDE('../x').data);
      },
      SETUP_TIMEOUT,
    );

    it.each(UNREACHED_SUBMODULES)(
      'Then the %s submodule is listed but not recursed into in git and in tsgit',
      async (shape, leaveUnreached) => {
        // Arrange
        const { theirs, ours } = await nestedSubmodule(`submodule-nested-${shape}`, 'populated');
        for (const dir of [theirs, ours]) leaveUnreached(dir);

        // Act
        const expected = runTheirs(theirs, ['submodule', 'status', '--recursive']);
        const repo = await openRepository({ cwd: ours });
        const result = await repo.submodule.list({ recursive: true }).finally(() => repo.dispose());

        // Assert
        expect(expected.exitCode).toBe(0);
        expect(statusPaths(expected.stdout)).toEqual(['sub']);
        expect(result.entries.map((entry) => entry.path)).toEqual(['sub']);
      },
      SETUP_TIMEOUT,
    );

    it(
      'Then an unpopulated nested submodule lists both levels in git and in tsgit',
      async () => {
        // Arrange
        const { theirs, ours } = await nestedSubmodule(
          'submodule-nested-unpopulated',
          'unpopulated',
        );

        // Act
        const expected = runTheirs(theirs, ['submodule', 'status', '--recursive']);
        const repo = await openRepository({ cwd: ours });
        const result = await repo.submodule.list({ recursive: true }).finally(() => repo.dispose());

        // Assert
        expect(expected.exitCode).toBe(0);
        expect(result.entries.map((entry) => entry.path)).toEqual(statusPaths(expected.stdout));
      },
      SETUP_TIMEOUT,
    );
  },
);
