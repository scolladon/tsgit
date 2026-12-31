/**
 * Cross-tool interop — submodule `init` / `sync` / `deinit` / `update`. Builds a real
 * superproject with one submodule (relative url + an `update` mode) using
 * canonical git, then drives tsgit's write verbs against fresh clones and
 * asserts the resulting `.git/config` `[submodule …]` sections and working-tree
 * state are byte-identical to what real `git submodule init/sync/deinit`
 * produces on an identical clone.
 *
 * @proves
 *   surface:        submodule.init, submodule.sync, submodule.deinit, submodule.update
 *   bucket:         cross-tool-interop
 *   unique:         tsgit submodule write verbs reproduce git's .git/config + worktree state
 *   interopSurface: submodule
 */
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createNodeContext } from '../../src/adapters/node/node-adapter.js';
import { rm as rmPaths } from '../../src/application/commands/rm.js';
import { status } from '../../src/application/commands/status.js';
import {
  submoduleAdd,
  submoduleDeinit,
  submoduleInit,
  submoduleSync,
  submoduleUpdate,
} from '../../src/application/commands/submodule.js';
import { TsgitError } from '../../src/domain/error.js';
import type { Context } from '../../src/ports/context.js';
import { backendTransport } from './http-backend-transport.js';
import { GIT_AVAILABLE, runGitEnv, tryRunGitWithExit } from './interop-helpers.js';
import { trackedContexts } from './repository-lifecycle.js';

const createTrackedNodeContext = trackedContexts(createNodeContext);

const ENV: NodeJS.ProcessEnv = {
  ...runGitEnv(),
  // git finds the keys of a submodule by a regular expression, which macOS refuses to
  // compile from a raw byte in a UTF-8 locale.
  LC_ALL: 'C',
  GIT_AUTHOR_NAME: 'A U Thor',
  GIT_AUTHOR_EMAIL: 'author@example.com',
  GIT_AUTHOR_DATE: '1700000000 +0000',
  GIT_COMMITTER_NAME: 'A U Thor',
  GIT_COMMITTER_EMAIL: 'author@example.com',
  GIT_COMMITTER_DATE: '1700000000 +0000',
};

const git = (cwd: string, ...args: ReadonlyArray<string>): string =>
  execFileSync('git', ['-c', 'protocol.file.allow=always', '-C', cwd, ...args], {
    env: ENV,
  }).toString();

/** The `[submodule …]` sections of a repo's `.git/config`, as raw text. */
const submoduleSections = (repoDir: string): string => {
  const text = readFileSync(path.join(repoDir, '.git', 'config'), 'utf8');
  const lines = text.split('\n');
  const out: string[] = [];
  let inSection = false;
  for (const line of lines) {
    if (/^\[/.test(line)) inSection = /^\[submodule /.test(line);
    if (inSection) out.push(line);
  }
  return out.join('\n');
};

const MODULE_CONFIG = '.git/modules/libs/sub/config';

/** The text of the submodule's own config, `undefined` when there is none. */
const moduleConfigOf = (repoDir: string): string | undefined => {
  const file = path.join(repoDir, MODULE_CONFIG);
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
};

/** A state without the `core` and `remote` sections, which name the clone. */
const sectionsOf = <T extends { readonly config: string }>(state: T): T => ({
  ...state,
  config: state.config.slice(Math.max(state.config.indexOf('[submodule '), 0)),
});

/** One character per byte, so a byte outside UTF-8 compares as itself. */
const latin1Of = (file: string): string => readFileSync(file, 'latin1');

const RAW_GITMODULES =
  '# caf\xe9\n[submodule "caf\xe9"]\n\tpath = libs/sub\n\turl = /u\xe9\n\tignore = all\n' +
  '[submodule "caf\xea"]\n\tpath = two\n\turl = /two\n';

const PEER_URL = 'http://peer.example/sub/.git';

interface RawNameRow {
  readonly label: string;
  /** Raw config lines both clones start from. */
  readonly config?: string;
  readonly theirs: (dir: string) => void;
  readonly ours: (ctx: Context) => Promise<unknown>;
}

const RAW_REGISTRATIONS =
  '[submodule "caf\xe9"]\n\turl = /u\n[submodule "caf\xea"]\n\turl = /two\n';

const RAW_NAME_ROWS: ReadonlyArray<RawNameRow> = [
  {
    label: 'init',
    theirs: (dir) => git(dir, 'submodule', '-q', 'init', 'libs/sub'),
    ours: (ctx) => submoduleInit(ctx, { paths: ['libs/sub'] }),
  },
  {
    label: 'deinit',
    config: RAW_REGISTRATIONS,
    theirs: (dir) => git(dir, 'submodule', '-q', 'deinit', 'libs/sub'),
    ours: (ctx) => submoduleDeinit(ctx, { paths: ['libs/sub'] }),
  },
  {
    label: 'rm',
    theirs: (dir) => git(dir, 'rm', '-q', 'libs/sub'),
    ours: (ctx) => rmPaths(ctx, ['libs/sub']),
  },
  {
    label: 'add of another submodule',
    theirs: (dir) =>
      git(
        dir,
        '-c',
        `url.${path.join(base, 'sub')}.insteadOf=${PEER_URL}`,
        'submodule',
        'add',
        '-q',
        PEER_URL,
        'plain',
      ),
    ours: (ctx) =>
      submoduleAdd({ ...ctx, transport: backendTransport(base) }, { url: PEER_URL, path: 'plain' }),
  },
];

const NO_WAIT = '[core]\n\tconfigLockTimeout = 0\n';
const BAD_TIMEOUT = '[core]\n\tconfigLockTimeout = abc\n';
const PAIR = ['a', 'b'] as const;

const superConfigOf = (dir: string): string => path.join(dir, '.git', 'config');

const pairModuleConfigOf = (dir: string, name: string): string =>
  path.join(dir, '.git', 'modules', name, 'config');

const holdLockOf = (file: string): void => writeFileSync(`${file}.lock`, '');

/** Every config `sync` may write, and whether a lock stands beside it. */
const syncStateOf = (dir: string) =>
  [superConfigOf(dir), ...PAIR.map((name) => pairModuleConfigOf(dir, name))].map((file) => ({
    config: readFileSync(file, 'utf8'),
    locked: existsSync(`${file}.lock`),
  }));

const GIT_SYNC_FAULTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/could not lock config file/, 'lock'],
  [/has multiple values|cannot overwrite multiple values/, 'several'],
];

const TSGIT_SYNC_FAULTS: Readonly<Record<string, string>> = {
  RESOURCE_LOCKED: 'lock',
  CONFIG_MULTIPLE_VALUES: 'several',
};

/** `done`, else the name of the config fault that ended the verb. */
const gitOutcome = (dir: string, ...args: ReadonlyArray<string>): string => {
  const { exitCode, stderr } = tryRunGitWithExit(['-C', dir, ...args], { env: ENV });
  if (exitCode === 0) return 'done';
  return GIT_SYNC_FAULTS.find(([fault]) => fault.test(stderr))?.[1] ?? `git ${exitCode} ${stderr}`;
};

const tsgitOutcome = async (
  dir: string,
  run: (ctx: Context) => Promise<unknown>,
): Promise<string> => {
  try {
    await run(createTrackedNodeContext({ workDir: dir }));
  } catch (err) {
    if (!(err instanceof TsgitError)) throw err;
    return TSGIT_SYNC_FAULTS[err.data.code] ?? err.data.code;
  }
  return 'done';
};

const gitSync = (dir: string): string => gitOutcome(dir, 'submodule', 'sync');

const SYNC_ROWS: ReadonlyArray<{
  readonly label: string;
  readonly prepare: (dir: string) => void;
  /** How both tools end. */
  readonly end: 'done' | 'lock' | 'several';
}> = [
  {
    label: "the superproject's config locked",
    end: 'lock',
    prepare: (dir) => holdLockOf(superConfigOf(dir)),
  },
  {
    label: "a module's config locked",
    end: 'lock',
    prepare: (dir) => holdLockOf(pairModuleConfigOf(dir, 'a')),
  },
  {
    label: "the superproject's url of the second submodule held twice",
    end: 'several',
    prepare: (dir) => {
      git(dir, 'config', '--add', 'submodule.b.url', 'twice');
    },
  },
  {
    label: "a module's remote url held twice",
    end: 'several',
    prepare: (dir) => {
      git(dir, 'config', '-f', pairModuleConfigOf(dir, 'a'), '--add', 'remote.origin.url', 'twice');
    },
  },
  {
    label: "a bad lock timeout in a module's own config",
    end: 'done',
    prepare: (dir) => appendFileSync(pairModuleConfigOf(dir, 'a'), BAD_TIMEOUT),
  },
];

const gitmodulesOf = (dir: string): string => path.join(dir, '.gitmodules');

/** `.gitmodules` recorded nowhere, and a link to `modules.txt` in the work tree. */
const linkGitmodules = (dir: string): void => {
  git(dir, 'rm', '-q', '--cached', '.gitmodules');
  git(dir, 'commit', '-qm', 'untrack');
  renameSync(gitmodulesOf(dir), path.join(dir, 'modules.txt'));
  symlinkSync('modules.txt', gitmodulesOf(dir));
};

const GITMODULES_FAULTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/could not lock config file/, 'lock'],
  [/has multiple values/, 'several'],
  [/invalid path '\.gitmodules'/, 'invalid path'],
  [/bad numeric config value/, 'bad number'],
];

const TSGIT_GITMODULES_FAULTS: Readonly<Record<string, string>> = {
  RESOURCE_LOCKED: 'lock',
  CONFIG_MULTIPLE_VALUES: 'several',
  INVALID_INDEX_ENTRY: 'invalid path',
  CONFIG_BAD_NUMERIC_VALUE: 'bad number',
};

interface GitmodulesVerb {
  readonly label: string;
  readonly args: ReadonlyArray<string>;
  readonly ours: (ctx: Context) => Promise<unknown>;
}

const ADD_PLAIN: GitmodulesVerb = {
  label: 'add',
  args: ['submodule', 'add', '-q', PEER_URL, 'plain'],
  ours: (ctx) =>
    submoduleAdd({ ...ctx, transport: backendTransport(base) }, { url: PEER_URL, path: 'plain' }),
};

const ADD_BRANCH: GitmodulesVerb = {
  label: 'add with a branch',
  args: ['submodule', 'add', '-q', '-b', 'main', PEER_URL, 'plain'],
  ours: (ctx) =>
    submoduleAdd(
      { ...ctx, transport: backendTransport(base) },
      { url: PEER_URL, path: 'plain', branch: 'main' },
    ),
};

const RM_SUB: GitmodulesVerb = {
  label: 'rm',
  args: ['rm', '-q', 'libs/sub'],
  ours: (ctx) => rmPaths(ctx, ['libs/sub']),
};

const gitVerdict = (dir: string, { args }: GitmodulesVerb): string => {
  const rewrite = `url.${path.join(base, 'sub')}.insteadOf=${PEER_URL}`;
  const { exitCode, stderr } = tryRunGitWithExit(
    ['-c', rewrite, '-c', 'protocol.file.allow=always', '-C', dir, ...args],
    { env: ENV },
  );
  if (exitCode === 0) return 'done';
  return (
    GITMODULES_FAULTS.find(([fault]) => fault.test(stderr))?.[1] ?? `git ${exitCode} ${stderr}`
  );
};

const tsgitVerdict = async (
  dir: string,
  run: (ctx: Context) => Promise<unknown>,
): Promise<string> => {
  try {
    await run(createTrackedNodeContext({ workDir: dir }));
  } catch (err) {
    if (!(err instanceof TsgitError)) throw err;
    return TSGIT_GITMODULES_FAULTS[err.data.code] ?? err.data.code;
  }
  return 'done';
};

/** What `add` and `rm` leave of `.gitmodules`, the index and the two submodules. */
const gitmodulesStateOf = (dir: string) => ({
  isLink: lstatSync(gitmodulesOf(dir)).isSymbolicLink(),
  gitmodules: readFileSync(gitmodulesOf(dir), 'utf8'),
  index: git(dir, 'ls-files', '--stage'),
  config: submoduleSections(dir),
  present: ['libs/sub', 'plain', '.git/modules/plain', '.gitmodules.lock'].map((name) =>
    existsSync(path.join(dir, name)),
  ),
});

const GITMODULES_ROWS: ReadonlyArray<{
  readonly state: string;
  readonly verb: GitmodulesVerb;
  readonly prepare: (dir: string) => void;
}> = [
  ...[ADD_PLAIN, RM_SUB].flatMap((verb) => [
    {
      state: '.gitmodules.lock held',
      verb,
      prepare: (dir: string) => holdLockOf(gitmodulesOf(dir)),
    },
    { state: 'an untracked .gitmodules that is a link', verb, prepare: linkGitmodules },
  ]),
  ...['path = plain', 'url = /second', 'branch = second'].map((second) => ({
    state: `a row of the name with a second ${second}`,
    verb: ADD_BRANCH,
    prepare: (dir: string) =>
      appendFileSync(
        gitmodulesOf(dir),
        `[submodule "plain"]\n\tpath = plain\n\turl = /first\n\tbranch = first\n\t${second}\n`,
      ),
  })),
];

const INIT: GitmodulesVerb = {
  label: 'init',
  args: ['submodule', 'init'],
  ours: (ctx) => submoduleInit(ctx),
};

const DEINIT: GitmodulesVerb = {
  label: 'deinit',
  args: ['submodule', 'deinit', 'libs/sub'],
  ours: (ctx) => submoduleDeinit(ctx, { paths: ['libs/sub'] }),
};

const appendBadTimeout = (dir: string): void => appendFileSync(superConfigOf(dir), BAD_TIMEOUT);

const addTwice = (dir: string, key: string, value: string): void => {
  for (const times of [1, 2]) git(dir, 'config', '--add', key, `${value}${times}`);
};

const holdSuperLock = (dir: string): void => holdLockOf(superConfigOf(dir));

/** A registration that lacks only `active`: its url and update mode stand, `active` says no. */
const registerInactive = (dir: string): void => {
  git(dir, 'config', 'submodule.libs/sub.url', path.join(base, 'sub'));
  git(dir, 'config', 'submodule.libs/sub.update', 'rebase');
  git(dir, 'config', 'submodule.libs/sub.active', 'false');
};

const checkOutSubmodule = (dir: string): void => {
  git(dir, 'submodule', '-q', 'update', '--init');
};

const LOCK_ROWS: ReadonlyArray<{
  readonly state: string;
  readonly verb: GitmodulesVerb;
  readonly prepare: (dir: string) => void;
}> = [
  { state: "the superproject's config locked", verb: ADD_PLAIN, prepare: holdSuperLock },
  {
    state: 'the url of the new submodule held twice',
    verb: ADD_PLAIN,
    prepare: (dir) => addTwice(dir, 'submodule.plain.url', '/u'),
  },
  { state: 'a url to write and the config locked', verb: INIT, prepare: holdSuperLock },
  {
    state: 'only active to write and the config locked',
    verb: INIT,
    prepare: (dir) => {
      registerInactive(dir);
      holdSuperLock(dir);
    },
  },
  {
    state: 'active held twice',
    verb: INIT,
    prepare: (dir) => {
      for (const value of ['false', 'false']) {
        git(dir, 'config', '--add', 'submodule.libs/sub.active', value);
      }
    },
  },
  {
    state: "the superproject's config locked",
    verb: DEINIT,
    prepare: (dir) => {
      checkOutSubmodule(dir);
      holdSuperLock(dir);
    },
  },
  {
    state: "the module's config locked",
    verb: DEINIT,
    prepare: (dir) => {
      checkOutSubmodule(dir);
      holdLockOf(path.join(dir, MODULE_CONFIG));
    },
  },
  { state: 'a bad lock timeout', verb: ADD_PLAIN, prepare: appendBadTimeout },
  {
    state: 'a bad lock timeout',
    verb: INIT,
    prepare: (dir) => {
      registerInactive(dir);
      appendBadTimeout(dir);
    },
  },
  {
    state: 'a bad lock timeout',
    verb: DEINIT,
    prepare: (dir) => {
      checkOutSubmodule(dir);
      appendBadTimeout(dir);
    },
  },
  {
    state: 'a bad lock timeout and an emptied directory',
    verb: DEINIT,
    prepare: (dir) => {
      checkOutSubmodule(dir);
      rmSync(path.join(dir, 'libs/sub'), { recursive: true });
      mkdirSync(path.join(dir, 'libs/sub'));
      appendBadTimeout(dir);
    },
  },
];

const textIfThere = (file: string): string | undefined =>
  existsSync(file) ? readFileSync(file, 'utf8') : undefined;

/** What `add`, `init` and `deinit` leave of the two configs, the index and the directories. */
const registrationStateOf = (dir: string) => ({
  config: readFileSync(superConfigOf(dir), 'utf8'),
  moduleConfig: moduleConfigOf(dir),
  gitmodules: textIfThere(gitmodulesOf(dir)),
  index: git(dir, 'ls-files', '--stage'),
  checkout: existsSync(path.join(dir, 'libs', 'sub'))
    ? readdirSync(path.join(dir, 'libs', 'sub')).sort()
    : 'absent',
  locks: [superConfigOf(dir), path.join(dir, MODULE_CONFIG)].map((file) =>
    existsSync(`${file}.lock`),
  ),
});

const MODULE_DIR = '.git/modules/libs/sub';

const holdModuleConfigLock = (dir: string): void => holdLockOf(path.join(dir, MODULE_CONFIG));

const recordElsewhere = (dir: string): void => {
  git(dir, 'config', '-f', MODULE_CONFIG, 'core.worktree', '../../../../other');
};

const emptySubmodule = (dir: string): void => {
  rmSync(path.join(dir, 'libs/sub'), { recursive: true });
  mkdirSync(path.join(dir, 'libs/sub'));
};

/** An emptied path whose module records no work tree, as `deinit` leaves it. */
const deinitAndRegister = (dir: string): void => {
  git(dir, 'submodule', '-q', 'deinit', 'libs/sub');
  git(dir, 'submodule', '-q', 'init', 'libs/sub');
};

const UPDATE_ROWS: ReadonlyArray<{
  readonly state: string;
  readonly prepare: (dir: string) => void;
}> = [
  { state: 'the right work tree recorded and the module locked', prepare: holdModuleConfigLock },
  {
    state: 'the right work tree recorded and a bad timeout in the module',
    prepare: (dir) => appendFileSync(path.join(dir, MODULE_CONFIG), BAD_TIMEOUT),
  },
  {
    state: 'another work tree recorded and the module locked',
    prepare: (dir) => {
      recordElsewhere(dir);
      holdModuleConfigLock(dir);
    },
  },
  {
    state: 'an emptied path, no work tree recorded and the module locked',
    prepare: (dir) => {
      deinitAndRegister(dir);
      holdModuleConfigLock(dir);
    },
  },
  {
    state: 'an emptied path, a work tree recorded and the module locked',
    prepare: (dir) => {
      emptySubmodule(dir);
      holdModuleConfigLock(dir);
    },
  },
  {
    state: 'the right work tree recorded twice',
    prepare: (dir) => {
      git(dir, 'config', '-f', MODULE_CONFIG, '--add', 'core.worktree', '../../../../libs/sub');
    },
  },
];

/** What `update` leaves of the submodule's repository and of its checkout. */
const updateStateOf = (dir: string) => ({
  moduleConfig: moduleConfigOf(dir),
  head: textIfThere(path.join(dir, MODULE_DIR, 'HEAD')),
  hasModuleIndex: existsSync(path.join(dir, MODULE_DIR, 'index')),
  gitfile: textIfThere(path.join(dir, 'libs/sub/.git')),
  checkout: readdirSync(path.join(dir, 'libs/sub')).sort(),
  locked: existsSync(path.join(dir, `${MODULE_CONFIG}.lock`)),
});

let base: string;
let superDir: string;
let cloneCounter = 0;

const freshClone = (): string => {
  cloneCounter += 1;
  const dir = path.join(base, `clone-${cloneCounter}`);
  git(base, 'clone', '-q', superDir, dir);
  return dir;
};

beforeAll(() => {
  if (!GIT_AVAILABLE) return;
  base = mkdtempSync(path.join(os.tmpdir(), 'tsgit-submodule-interop-'));
  // A submodule source repo.
  const subDir = path.join(base, 'sub');
  git(base, 'init', '-q', '-b', 'main', subDir);
  writeFileSync(path.join(subDir, 'a.txt'), 'hi\n');
  git(subDir, 'add', 'a.txt');
  git(subDir, 'commit', '-qm', 'sub init');
  // A superproject pinning it via a relative url, with an `update` mode.
  superDir = path.join(base, 'super');
  git(base, 'init', '-q', '-b', 'main', superDir);
  writeFileSync(path.join(superDir, 'r.txt'), 'root\n');
  git(superDir, 'add', 'r.txt');
  git(superDir, 'commit', '-qm', 'root');
  git(superDir, 'submodule', 'add', '../sub', 'libs/sub');
  git(superDir, 'config', '-f', '.gitmodules', 'submodule.libs/sub.update', 'rebase');
  git(superDir, 'add', '.gitmodules');
  git(superDir, 'commit', '-qm', 'add submodule');
}, 60_000);

afterAll(async () => {
  if (base !== undefined) await rm(base, { recursive: true, force: true });
});

describe.skipIf(!GIT_AVAILABLE)('integration/submodule write-side interop', () => {
  describe('Given a fresh clone with an un-initialised submodule', () => {
    describe('When init runs', () => {
      it('Then the .git/config submodule section matches git submodule init', async () => {
        // Arrange
        const gitClone = freshClone();
        const tsgitClone = freshClone();

        // Act
        git(gitClone, 'submodule', 'init');
        await submoduleInit(createTrackedNodeContext({ workDir: tsgitClone }));

        // Assert
        expect(submoduleSections(tsgitClone)).toBe(submoduleSections(gitClone));
        expect(submoduleSections(tsgitClone)).toContain('active = true');
        expect(submoduleSections(tsgitClone)).toContain('update = rebase');
      });
    });
  });

  describe('Given an initialised, checked-out submodule whose url changed', () => {
    describe('When sync runs', () => {
      it('Then both the superproject and submodule remote urls match git submodule sync', async () => {
        // Arrange — clone, init+update (checkout), then re-point .gitmodules
        const gitClone = freshClone();
        const tsgitClone = freshClone();
        for (const clone of [gitClone, tsgitClone]) {
          git(clone, 'submodule', 'update', '--init');
          git(clone, 'config', '-f', '.gitmodules', 'submodule.libs/sub.url', '../sub');
        }

        // Act
        git(gitClone, 'submodule', 'sync');
        await submoduleSync(createTrackedNodeContext({ workDir: tsgitClone }));

        // Assert
        expect(submoduleSections(tsgitClone)).toBe(submoduleSections(gitClone));
        const moduleConfig = (clone: string): string =>
          readFileSync(path.join(clone, '.git', 'modules', 'libs', 'sub', 'config'), 'utf8');
        expect(moduleConfig(tsgitClone)).toBe(moduleConfig(gitClone));
      });
    });
  });

  describe('Given a checked-out submodule whose git directory names its working tree', () => {
    describe.each([
      { state: 'as update left it', prepare: (): void => {} },
      {
        state: 'its directory emptied',
        prepare: (dir: string): void => {
          rmSync(path.join(dir, 'libs/sub'), { recursive: true });
          mkdirSync(path.join(dir, 'libs/sub'));
        },
      },
      {
        state: 'its directory gone',
        prepare: (dir: string): void => rmSync(path.join(dir, 'libs/sub'), { recursive: true }),
      },
      {
        state: 'the key held twice',
        prepare: (dir: string): void => {
          git(dir, 'config', '-f', MODULE_CONFIG, '--add', 'core.worktree', '../../../../other');
        },
      },
      {
        state: 'its config damaged',
        prepare: (dir: string): void => appendFileSync(path.join(dir, MODULE_CONFIG), '[bad\n'),
      },
      {
        state: 'its config gone',
        prepare: (dir: string): void => rmSync(path.join(dir, MODULE_CONFIG)),
      },
    ])('When a forced deinit runs, $state', ({ prepare }) => {
      it('Then the config of the git directory matches git', async () => {
        // Arrange
        const seeded = freshClone();
        git(seeded, 'submodule', '-q', 'update', '--init');
        prepare(seeded);
        const peer = path.join(path.dirname(seeded), `${path.basename(seeded)}-peer`);
        cpSync(seeded, peer, { recursive: true });
        git(peer, 'submodule', '-q', 'deinit', '-f', 'libs/sub');
        const sut = submoduleDeinit;

        // Act
        await sut(createTrackedNodeContext({ workDir: seeded }), {
          paths: ['libs/sub'],
          force: true,
        });

        // Assert
        expect(moduleConfigOf(seeded)).toBe(moduleConfigOf(peer));
        expect(submoduleSections(seeded)).toBe(submoduleSections(peer));
      });
    });
  });

  describe('Given two checked-out submodules whose urls changed', () => {
    let pairDir: string;

    beforeAll(() => {
      pairDir = path.join(base, 'pair');
      git(base, 'init', '-q', '-b', 'main', pairDir);
      for (const name of PAIR) git(pairDir, 'submodule', '-q', 'add', '../sub', name);
      git(pairDir, 'commit', '-qm', 'two submodules');
    }, 60_000);

    const movedClone = (): string => {
      cloneCounter += 1;
      const dir = path.join(base, `clone-${cloneCounter}`);
      git(base, 'clone', '-q', pairDir, dir);
      git(dir, 'submodule', '-q', 'update', '--init');
      for (const name of PAIR) {
        git(dir, 'config', '-f', '.gitmodules', `submodule.${name}.url`, '../moved');
      }
      appendFileSync(superConfigOf(dir), NO_WAIT);
      return dir;
    };

    describe('When git and tsgit each sync', () => {
      it.each(SYNC_ROWS)(
        'Then over $label both end alike and leave the same configs',
        async ({ prepare, end }) => {
          // Arrange
          const seeded = movedClone();
          prepare(seeded);
          const peer = `${seeded}-peer`;
          cpSync(seeded, peer, { recursive: true });
          const theirs = gitSync(peer);
          const sut = submoduleSync;

          // Act
          const result = await tsgitOutcome(seeded, sut);

          // Assert
          expect(theirs).toBe(end);
          expect(result).toBe(end);
          expect(syncStateOf(seeded)).toEqual(syncStateOf(peer));
        },
      );
    });
  });

  describe('Given a submodule to add or remove and a .gitmodules not to be written over', () => {
    describe('When git and tsgit each run the verb', () => {
      it.each(GITMODULES_ROWS)(
        'Then $verb.label over $state ends alike and leaves the same state',
        async ({ verb, prepare }) => {
          // Arrange
          const seeded = freshClone();
          git(seeded, 'submodule', '-q', 'update', '--init');
          appendFileSync(superConfigOf(seeded), NO_WAIT);
          prepare(seeded);
          const peer = `${seeded}-peer`;
          cpSync(seeded, peer, { recursive: true, verbatimSymlinks: true });
          const theirs = gitVerdict(peer, verb);
          const sut = verb.ours;

          // Act
          const result = await tsgitVerdict(seeded, sut);

          // Assert
          expect(result).toBe(theirs);
          expect(gitmodulesStateOf(seeded)).toEqual(gitmodulesStateOf(peer));
        },
      );
    });
  });

  describe('Given a config that cannot take the registration', () => {
    describe('When git and tsgit each run the verb', () => {
      it.each(LOCK_ROWS)(
        'Then $verb.label over $state ends alike and leaves the same state',
        async ({ verb, prepare }) => {
          // Arrange
          const seeded = freshClone();
          appendFileSync(superConfigOf(seeded), NO_WAIT);
          prepare(seeded);
          const peer = `${seeded}-peer`;
          cpSync(seeded, peer, { recursive: true });
          const theirs = gitVerdict(peer, verb);
          const sut = verb.ours;

          // Act
          const result = await tsgitVerdict(seeded, sut);

          // Assert
          expect(result).toBe(theirs);
          expect(registrationStateOf(seeded)).toEqual(registrationStateOf(peer));
        },
      );
    });
  });

  describe('Given a submodule whose repository cannot take core.worktree', () => {
    describe('When git and tsgit each run update', () => {
      it.each(UPDATE_ROWS)(
        'Then over $state both end alike and leave the same state',
        async ({ prepare }) => {
          // Arrange
          const seeded = freshClone();
          checkOutSubmodule(seeded);
          appendFileSync(superConfigOf(seeded), NO_WAIT);
          prepare(seeded);
          const peer = `${seeded}-peer`;
          cpSync(seeded, peer, { recursive: true });
          const theirs = gitOutcome(peer, 'submodule', '-q', 'update');
          const sut = submoduleUpdate;

          // Act
          const result = await tsgitOutcome(seeded, sut);

          // Assert
          expect(result).toBe(theirs);
          expect(updateStateOf(seeded)).toEqual(updateStateOf(peer));
        },
      );
    });
  });

  describe('Given an initialised, clean submodule', () => {
    describe('When deinit runs', () => {
      it('Then config + worktree match git submodule deinit', async () => {
        // Arrange
        const gitClone = freshClone();
        const tsgitClone = freshClone();
        for (const clone of [gitClone, tsgitClone]) {
          git(clone, 'submodule', 'update', '--init');
        }

        // Act
        git(gitClone, 'submodule', 'deinit', 'libs/sub');
        await submoduleDeinit(createTrackedNodeContext({ workDir: tsgitClone }), {
          paths: ['libs/sub'],
        });

        // Assert — no submodule config section remains in either
        expect(submoduleSections(tsgitClone)).toBe(submoduleSections(gitClone));
        expect(submoduleSections(tsgitClone)).toBe('');
        // Worktree dir is present but empty in both
        const worktree = (clone: string): readonly string[] =>
          readdirSync(path.join(clone, 'libs', 'sub'));
        expect(worktree(tsgitClone)).toEqual(worktree(gitClone));
        expect(worktree(tsgitClone)).toEqual([]);
        // The absorbed gitdir and .gitmodules survive deinit
        expect(existsSync(path.join(tsgitClone, '.git', 'modules', 'libs', 'sub'))).toBe(true);
        expect(existsSync(path.join(tsgitClone, '.gitmodules'))).toBe(true);
      });
    });
  });

  describe('Given all combined with an explicit pathspec', () => {
    describe('When deinit runs', () => {
      it('Then it refuses, as git does', async () => {
        // Arrange
        const gitClone = freshClone();
        const tsgitClone = freshClone();

        // Act & Assert — git refuses (non-zero exit)
        let gitRefused = false;
        try {
          git(gitClone, 'submodule', 'deinit', '--all', 'libs/sub');
        } catch {
          gitRefused = true;
        }
        expect(gitRefused).toBe(true);

        // tsgit refuses with INVALID_OPTION before touching the working tree
        let thrown: unknown;
        try {
          await submoduleDeinit(createTrackedNodeContext({ workDir: tsgitClone }), {
            all: true,
            paths: ['libs/sub'],
          });
        } catch (err) {
          thrown = err;
        }
        expect(thrown).toBeInstanceOf(TsgitError);
        expect((thrown as TsgitError).data).toMatchObject({
          code: 'INVALID_OPTION',
          option: 'submodule.deinit',
          reason: expect.stringContaining('incompatible'),
        });
      });
    });
  });

  describe('Given a submodule with local modifications', () => {
    describe('When deinit runs without force', () => {
      it('Then it refuses, as git does', async () => {
        // Arrange
        const gitClone = freshClone();
        const tsgitClone = freshClone();
        for (const clone of [gitClone, tsgitClone]) {
          git(clone, 'submodule', 'update', '--init');
          writeFileSync(path.join(clone, 'libs', 'sub', 'untracked.txt'), 'dirty\n');
        }

        // Act & Assert — git refuses (non-zero exit)
        let gitRefused = false;
        try {
          git(gitClone, 'submodule', 'deinit', 'libs/sub');
        } catch {
          gitRefused = true;
        }
        expect(gitRefused).toBe(true);

        // tsgit refuses with SUBMODULE_HAS_MODIFICATIONS
        let thrown: unknown;
        try {
          await submoduleDeinit(createTrackedNodeContext({ workDir: tsgitClone }), {
            paths: ['libs/sub'],
          });
        } catch (err) {
          thrown = err;
        }
        expect(thrown).toBeInstanceOf(TsgitError);
        expect((thrown as TsgitError).data.code).toBe('SUBMODULE_HAS_MODIFICATIONS');
      });
    });
  });

  describe('Given a .gitmodules that calls two submodules by raw names a byte apart', () => {
    const rawClone = (config: string): string => {
      const dir = freshClone();
      writeFileSync(path.join(dir, '.gitmodules'), Buffer.from(RAW_GITMODULES, 'latin1'));
      git(dir, 'commit', '-qam', 'raw names');
      appendFileSync(path.join(dir, '.git', 'config'), Buffer.from(config, 'latin1'));
      return dir;
    };

    const stateOf = (dir: string) => ({
      config: latin1Of(path.join(dir, '.git', 'config')),
      gitmodules: latin1Of(path.join(dir, '.gitmodules')),
      index: git(dir, 'ls-files', '--stage'),
    });

    describe('When git and tsgit each run the same verb', () => {
      it.each(RAW_NAME_ROWS)(
        'Then $label leaves the same config, .gitmodules and index',
        async ({ config = '', theirs, ours }) => {
          // Arrange
          const gitClone = rawClone(config);
          const tsgitClone = rawClone(config);
          theirs(gitClone);
          const sut = ours;

          // Act
          await sut(createTrackedNodeContext({ workDir: tsgitClone }));

          // Assert
          const result = sectionsOf(stateOf(tsgitClone));
          expect(result).toEqual(sectionsOf(stateOf(gitClone)));
        },
      );
    });

    describe('When status is asked with the ignore mode under the raw name', () => {
      it.each([
        { label: 'the name of the submodule', name: 'caf\xe9', expected: ' M libs/sub\n' },
        { label: 'a name one byte apart', name: 'caf\xea', expected: '' },
      ])(
        'Then the mode none under $label reports $expected, as git does',
        async ({ name, expected }) => {
          // Arrange
          const dir = freshClone();
          git(dir, 'submodule', '-q', 'update', '--init');
          writeFileSync(path.join(dir, '.gitmodules'), Buffer.from(RAW_GITMODULES, 'latin1'));
          git(dir, 'commit', '-qam', 'raw names');
          writeFileSync(path.join(dir, 'libs', 'sub', 'a.txt'), 'changed\n');
          appendFileSync(
            path.join(dir, '.git', 'config'),
            Buffer.from(`[submodule "${name}"]\n\tignore = none\n`, 'latin1'),
          );
          const theirs = git(dir, 'status', '--porcelain');
          const sut = status;

          // Act
          const result = await sut(createTrackedNodeContext({ workDir: dir }));

          // Assert
          expect(theirs).toBe(expected);
          expect(result.changes.map((change) => ` M ${change.path}\n`).join('')).toBe(expected);
        },
      );
    });
  });
});
