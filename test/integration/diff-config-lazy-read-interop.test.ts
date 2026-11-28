import { appendFile, cp, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { openRepository } from '../../src/index.node.js';
import type { Repository } from '../../src/repository.js';
import { GIT_AVAILABLE, git, runGitEnv, tryRunGitWithExit } from './interop-helpers.js';

const SETUP_TIMEOUT = 60_000;
const GIT_FATAL_EXIT = 128;
const REN = '[diff]\n\trenames = maybe\n';
const DRV = '[diff "foo"]\n\tbinary = maybe\n';
const IC = '[core]\n\tignorecase = maybe\n';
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
const twin = async (slug: string, fragment: string): Promise<Twin> => {
  const theirs = await buildFixture(slug);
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

const ROWS = VERBS.flatMap((verb) =>
  (
    [
      ['diff.foo.binary', DRV, DRV_KEY],
      ['diff.renames', REN, REN_KEY],
    ] as const
  ).map(([label, fragment, key]) => [`${verb.name} on ${label}`, verb, fragment, key] as const),
);

afterAll(async () => {
  await Promise.all(createdDirs.map((d) => rm(d, { recursive: true, force: true })));
});

describe.skipIf(!GIT_AVAILABLE)('Given a malformed diff key, When a ui-class verb runs', () => {
  it.each(ROWS)(
    'Then %s refuses in git and in tsgit',
    async (_label, verb, fragment, key) => {
      // Arrange
      const { theirs, ours } = await twin(`ui-${verb.name}`, fragment);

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

describe.skipIf(!GIT_AVAILABLE)('Given a malformed diff.renames and an unknown revision', () => {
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
});

describe.skipIf(!GIT_AVAILABLE)('Given a malformed diff.renames on an unborn branch', () => {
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
});
