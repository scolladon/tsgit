/**
 * Cross-tool interop — a config write takes `<file>.lock`. Every row builds two
 * copies of one repository, runs canonical git on one and tsgit on the other,
 * and compares why each refused, then every file the two left behind: bytes,
 * mode, link text and any lock.
 *
 * @proves
 *   surface:        config
 *   bucket:         cross-tool-interop
 *   unique:         a config write waits for, refuses on and replaces the file as
 *                    git's lock does, links and modes included
 *   interopSurface: config
 */
import {
  chmod,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createNodeContext } from '../../src/adapters/node/node-adapter.js';
import {
  configGet,
  configRemoveSection,
  configRenameSection,
  configSet,
  configUnset,
  configUnsetAll,
} from '../../src/application/commands/config.js';
import { init } from '../../src/application/commands/init.js';
import { push } from '../../src/application/commands/push.js';
import {
  remoteAdd,
  remoteRemove,
  remoteRename,
  remoteSetUrl,
} from '../../src/application/commands/remote.js';
import { __resetConfigCacheForTests } from '../../src/application/primitives/config-read.js';
import {
  setConfigEntry,
  updateConfigFileEntries,
} from '../../src/application/primitives/update-config.js';
import type { TsgitError } from '../../src/domain/error.js';
import type { Context } from '../../src/ports/context.js';
import { backendTransport } from './http-backend-transport.js';
import { GIT_AVAILABLE, git, gitAsync, tryRunGitWithExit } from './interop-helpers.js';
import { trackedContexts } from './repository-lifecycle.js';

const ROW_TIMEOUT = 60_000;
const RELEASE_AFTER_MS = 200;
const BURST = 40;
const BESIDE = 25;
const PERMISSION_BITS = 0o7777;
const YEARS_OLD = 25;
const IS_WINDOWS = process.platform === 'win32';
const HONOURS_DIRECTORY_MODE = !IS_WINDOWS && process.getuid?.() !== 0;
const SKIPPED_ENTRIES = new Set(['hooks', 'info', 'objects', 'refs', 'description']);

const HELD_NO_WAIT = '[core]\n\tconfigLockTimeout = 0\n';
const LONG_WAIT = '[core]\n\tconfigLockTimeout = 20000\n';
const USER = '[user]\n\tname = Ada\n';

const openContext = trackedContexts(createNodeContext);

let root: string;
let template: string;
let copies = 0;

beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'tsgit-config-lock-')));
  template = path.join(root, 'template');
  if (!GIT_AVAILABLE) return;
  await mkdir(template);
  git(template, 'init', '-q', '-b', 'main');
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

type Prepare = (dir: string) => Promise<void>;

interface Pair {
  readonly peer: string;
  readonly ours: string;
}

const copyOfTemplate = async (prepare: Prepare): Promise<string> => {
  copies += 1;
  const dir = path.join(root, `copy-${copies}`);
  await cp(template, dir, { recursive: true });
  await prepare(dir);
  return dir;
};

const pairOf = async (prepare: Prepare): Promise<Pair> => ({
  peer: await copyOfTemplate(prepare),
  ours: await copyOfTemplate(prepare),
});

const configOf = (dir: string): string => path.join(dir, '.git', 'config');

const lockOf = (dir: string): string => `${configOf(dir)}.lock`;

const appendConfig = async (dir: string, text: string): Promise<void> => {
  await writeFile(configOf(dir), `${await readFile(configOf(dir), 'utf8')}${text}`);
};

const holdLock = (dir: string): Promise<void> => writeFile(lockOf(dir), '');

const configured =
  (text: string): Prepare =>
  (dir) =>
    appendConfig(dir, text);

const held =
  (text: string): Prepare =>
  async (dir) => {
    await appendConfig(dir, text);
    await holdLock(dir);
  };

const entryOf = async (file: string): Promise<string> => {
  const stat = await lstat(file);
  if (stat.isSymbolicLink()) return `link ${await readlink(file)}`;
  if (stat.isDirectory()) return 'directory';
  return `${(stat.mode & PERMISSION_BITS).toString(8)} ${await readFile(file, 'latin1')}`;
};

const treeOf = async (dir: string, under = ''): Promise<Record<string, string>> => {
  const tree: Record<string, string> = {};
  const listed = await readdir(path.join(dir, under), { withFileTypes: true });
  for (const item of listed.filter((entry) => !SKIPPED_ENTRIES.has(entry.name))) {
    const name = path.posix.join(under, item.name);
    tree[name] = await entryOf(path.join(dir, name));
    if (item.isDirectory()) Object.assign(tree, await treeOf(dir, name));
  }
  return tree;
};

const GIT_FAULTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/could not lock config file.*Permission denied/, 'denied'],
  [/could not lock config file.*No such file/, 'missing'],
  // A section command names no cause, so this is last of the lock patterns.
  [/could not lock config file/, 'lock'],
  [/invalid section name/, 'section-name'],
  [/invalid key|invalid variable name/, 'key'],
  [/bad numeric config value/, 'number'],
  [/bad config/, 'parse'],
  [/no such section/, 'no-section'],
  [/has multiple values|cannot overwrite multiple values/, 'several'],
  [/renaming remote references failed/, 'ref-exists'],
];

const TSGIT_FAULTS: Readonly<Record<string, string>> = {
  RESOURCE_LOCKED: 'lock',
  PERMISSION_DENIED: 'denied',
  FILE_NOT_FOUND: 'missing',
  INVALID_OPTION: 'section-name',
  CONFIG_KEY_INVALID: 'key',
  CONFIG_BAD_NUMERIC_VALUE: 'number',
  CONFIG_PARSE_ERROR: 'parse',
  CONFIG_SECTION_NOT_FOUND: 'no-section',
  CONFIG_MULTIPLE_VALUES: 'several',
  REF_UPDATE_CONFLICT: 'ref-exists',
};

const gitFault = (dir: string, args: ReadonlyArray<string>): string => {
  const { exitCode, stderr } = tryRunGitWithExit(['-C', dir, ...args]);
  if (exitCode === 0) return 'done';
  return GIT_FAULTS.find(([pattern]) => pattern.test(stderr))?.[1] ?? `git ${exitCode} ${stderr}`;
};

type Write = (ctx: Context) => Promise<unknown>;

const tsgitFault = async (dir: string, write: Write): Promise<string> => {
  __resetConfigCacheForTests();
  try {
    await write(openContext({ workDir: dir }));
  } catch (err) {
    const { data } = err as TsgitError;
    if (data === undefined) throw err;
    return TSGIT_FAULTS[data.code] ?? data.code;
  }
  return 'done';
};

interface Row {
  readonly label: string;
  readonly prepare: Prepare;
  /** The whole git command, `config` included. */
  readonly args: ReadonlyArray<string>;
  readonly write: Write;
}

interface Outcome {
  readonly fault: string;
  readonly tree: Record<string, string>;
}

const bothSides = async ({
  prepare,
  args,
  write,
}: Row): Promise<{ readonly peer: Outcome; readonly ours: Outcome }> => {
  const pair = await pairOf(prepare);
  return {
    peer: { fault: gitFault(pair.peer, args), tree: await treeOf(pair.peer) },
    ours: { fault: await tsgitFault(pair.ours, write), tree: await treeOf(pair.ours) },
  };
};

const set = (key: string, value: string): Pick<Row, 'args' | 'write'> => ({
  args: ['config', key, value],
  write: (ctx) => configSet(ctx, { key, value }),
});

const unset = (key: string): Pick<Row, 'args' | 'write'> => ({
  args: ['config', '--unset', key],
  write: (ctx) => configUnset(ctx, { key }),
});

const unsetAll = (key: string): Pick<Row, 'args' | 'write'> => ({
  args: ['config', '--unset-all', key],
  write: (ctx) => configUnsetAll(ctx, { key }),
});

const rename = (oldName: string, newName: string): Pick<Row, 'args' | 'write'> => ({
  args: ['config', '--rename-section', oldName, newName],
  write: (ctx) => configRenameSection(ctx, { oldName, newName }),
});

const remove = (name: string): Pick<Row, 'args' | 'write'> => ({
  args: ['config', '--remove-section', name],
  write: (ctx) => configRemoveSection(ctx, { name }),
});

const grace = set('user.name', 'Grace');

const agedLock: Prepare = async (dir) => {
  await held(HELD_NO_WAIT)(dir);
  const then = new Date();
  then.setFullYear(then.getFullYear() - YEARS_OLD);
  await utimes(lockOf(dir), then, then);
};

const directoryLock: Prepare = async (dir) => {
  await appendConfig(dir, HELD_NO_WAIT);
  await mkdir(lockOf(dir));
};

const danglingLock: Prepare = async (dir) => {
  await appendConfig(dir, HELD_NO_WAIT);
  await symlink('nowhere', lockOf(dir));
};

const inWorktreeScope =
  (local: string, worktree: string): Prepare =>
  async (dir) => {
    await appendConfig(dir, `[extensions]\n\tworktreeConfig = true\n${local}`);
    await writeFile(path.join(dir, '.git', 'config.worktree'), worktree);
  };

const WAIT_ROWS: ReadonlyArray<Row> = [
  {
    label: 'a lock held past a 300 ms timeout',
    prepare: held('[core]\n\tconfigLockTimeout = 300\n'),
    ...grace,
  },
  ...['abc', ''].map(
    (value): Row => ({
      label: `a timeout of '${value}' and no lock`,
      prepare: configured(`[core]\n\tconfigLockTimeout = ${value}\n`),
      ...grace,
    }),
  ),
  {
    label: 'a valueless timeout and no lock',
    prepare: configured('[core]\n\tconfigLockTimeout\n'),
    ...grace,
  },
  {
    label: 'a bad timeout followed by a good one',
    prepare: held('[core]\n\tconfigLockTimeout = abc\n\tconfigLockTimeout = 0\n'),
    ...grace,
  },
  {
    label: 'a good timeout followed by a bad one',
    prepare: configured('[core]\n\tconfigLockTimeout = 0\n\tconfigLockTimeout = abc\n'),
    ...grace,
  },
  {
    label: 'a bad timeout in config.worktree',
    prepare: inWorktreeScope('', '[core]\n\tconfigLockTimeout = abc\n'),
    ...grace,
  },
  {
    label: 'a timeout in config.worktree over a bad local one',
    prepare: inWorktreeScope(
      '[core]\n\tconfigLockTimeout = abc\n',
      '[core]\n\tconfigLockTimeout = 0\n',
    ),
    ...grace,
  },
  { label: 'a lock that is 25 years old', prepare: agedLock, ...grace },
  { label: 'a directory in place of the lock', prepare: directoryLock, ...grace },
];

const ORDER_ROWS: ReadonlyArray<Row> = [
  { label: 'an invalid key', prepare: held(HELD_NO_WAIT), ...set('user.na_me', 'x') },
  {
    label: 'an invalid key and a bad timeout',
    prepare: held('[core]\n\tconfigLockTimeout = abc\n'),
    ...set('user.na_me', 'x'),
  },
  {
    label: 'an invalid new section name',
    prepare: held(`${HELD_NO_WAIT}${USER}`),
    ...rename('user', 'bad name'),
  },
  {
    label: 'a malformed config',
    prepare: held(`${HELD_NO_WAIT}[user]\n\tname = "open\n`),
    ...grace,
  },
  { label: 'a bad timeout', prepare: held('[core]\n\tconfigLockTimeout = abc\n'), ...grace },
  {
    label: 'a set of a doubled key',
    prepare: held(`${HELD_NO_WAIT}${USER}${USER}`),
    ...grace,
  },
  {
    label: 'an unset of a doubled key',
    prepare: held(`${HELD_NO_WAIT}${USER}${USER}`),
    ...unset('user.name'),
  },
  { label: 'an unset of an absent key', prepare: held(HELD_NO_WAIT), ...unset('user.name') },
  {
    label: 'an unset-all of an absent key',
    prepare: held(HELD_NO_WAIT),
    ...unsetAll('user.name'),
  },
  {
    label: 'a rename of an absent section',
    prepare: held(HELD_NO_WAIT),
    ...rename('absent', 'other'),
  },
  { label: 'a removal of an absent section', prepare: held(HELD_NO_WAIT), ...remove('absent') },
];

const originWith = (lines: string): Prepare =>
  configured(`[remote "origin"]\n${lines}\tfetch = +refs/heads/*:refs/remotes/origin/*\n`);

const setUrl = (push: boolean): Pick<Row, 'args' | 'write'> => ({
  args: ['remote', 'set-url', ...(push ? ['--push'] : []), 'origin', '/new'],
  write: (ctx) => remoteSetUrl(ctx, { name: 'origin', url: '/new', push }),
});

/** A git directory with a config and no `HEAD`: both tools initialise over it. */
const unborn =
  (config: string): Prepare =>
  async (dir) => {
    await rm(path.join(dir, '.git', 'HEAD'));
    await writeFile(configOf(dir), config);
  };

const initOver: Pick<Row, 'args' | 'write'> = {
  args: ['init', '-q', '--initial-branch=main'],
  write: (ctx) => init(ctx),
};

const SEVERAL_ROWS: ReadonlyArray<Row> = [
  {
    label: 'remote set-url over two urls',
    prepare: originWith('\turl = /a\n\turl = /b\n'),
    ...setUrl(false),
  },
  {
    label: 'remote set-url --push over two push urls',
    prepare: originWith('\turl = /a\n\tpushurl = /b\n\tpushurl = /c\n'),
    ...setUrl(true),
  },
  {
    label: 'remote rename with branch.main.remote held twice',
    prepare: configured(
      '[remote "origin"]\n\turl = /a\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n\tremote = origin\n',
    ),
    args: ['remote', 'rename', 'origin', 'upstream'],
    write: (ctx) => remoteRename(ctx, { from: 'origin', to: 'upstream' }),
  },
  {
    label: 'init over core.bare twice and nothing else',
    prepare: unborn('[core]\n\tbare = false\n\tbare = false\n'),
    ...initOver,
  },
  {
    label: 'init over core.bare twice among the format keys',
    prepare: unborn(
      '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tbare = false\n',
    ),
    ...initOver,
  },
  {
    label: 'init over core.filemode twice',
    prepare: unborn('[core]\n\tfilemode = true\n\tfilemode = true\n'),
    ...initOver,
  },
];

const ORIGIN = '[remote "origin"]\n\turl = /a\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n';
const TRACKING_MAIN = '[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n';

/** `origin` with one tracking ref, on a blob so that both copies hold the same ids. */
const withTrackingRef =
  (config: string, ...after: ReadonlyArray<Prepare>): Prepare =>
  async (dir) => {
    await writeFile(path.join(dir, 'blob'), 'tracked\n');
    const id = git(dir, 'hash-object', '-w', 'blob').trim();
    git(dir, '-c', 'core.logAllRefUpdates=false', 'update-ref', 'refs/remotes/origin/main', id);
    await appendConfig(dir, config);
    for (const step of after) await step(dir);
  };

const removeOrigin: Pick<Row, 'args' | 'write'> = {
  args: ['remote', 'remove', 'origin'],
  write: (ctx) => remoteRemove(ctx, { name: 'origin' }),
};

const REMOTE_ROWS: ReadonlyArray<Row> = [
  {
    label: 'remote add under a held lock',
    prepare: withTrackingRef(`${HELD_NO_WAIT}${ORIGIN}`, holdLock),
    args: ['remote', 'add', 'other', '/x'],
    write: (ctx) => remoteAdd(ctx, { name: 'other', url: '/x' }),
  },
  {
    label: 'remote rename under a held lock',
    prepare: withTrackingRef(`${HELD_NO_WAIT}${ORIGIN}${TRACKING_MAIN}`, holdLock),
    args: ['remote', 'rename', 'origin', 'upstream'],
    write: (ctx) => remoteRename(ctx, { from: 'origin', to: 'upstream' }),
  },
  {
    label: 'remote set-url under a held lock',
    prepare: withTrackingRef(`${HELD_NO_WAIT}${ORIGIN}`, holdLock),
    ...setUrl(false),
  },
  {
    label: 'remote remove under a held lock, a branch tracking the remote',
    prepare: withTrackingRef(`${HELD_NO_WAIT}${ORIGIN}${TRACKING_MAIN}`, holdLock),
    ...removeOrigin,
  },
  {
    label: 'remote remove under a held lock, no branch tracking the remote',
    prepare: withTrackingRef(`${HELD_NO_WAIT}${ORIGIN}`, holdLock),
    ...removeOrigin,
  },
  {
    label: 'remote remove with branch.main.merge held twice',
    prepare: withTrackingRef(`${ORIGIN}${TRACKING_MAIN}\tmerge = refs/heads/other\n`),
    ...removeOrigin,
  },
  {
    label: 'remote remove with branch.main.remote held twice',
    prepare: withTrackingRef(`${ORIGIN}${TRACKING_MAIN}\tremote = origin\n`),
    ...removeOrigin,
  },
];

const renameOrigin: Pick<Row, 'args' | 'write'> = {
  args: ['remote', 'rename', 'origin', 'upstream'],
  write: (ctx) => remoteRename(ctx, { from: 'origin', to: 'upstream' }),
};

const PUSH_REMOTE_MAIN = '[branch "main"]\n\tpushRemote = origin\n';
const PUSH_DEFAULT = '[remote]\n\tpushDefault = origin\n';
const PUSH_DEFAULT_TWICE = `${PUSH_DEFAULT}\tpushDefault = origin\n`;
const PUSHERS =
  '[branch "b"]\n\tPUSHREMOTE = origin\n[branch "a"]\n\tremote = origin\n\tpushRemote = origin\n';

/** `config.worktree` in force, naming `value` as the push default. */
const worktreePushDefault =
  (value: string): Prepare =>
  async (dir) => {
    git(dir, 'config', 'extensions.worktreeConfig', 'true');
    git(dir, 'config', '--worktree', 'remote.pushDefault', value);
  };

const PUSH_KEY_ROWS: ReadonlyArray<Row> = [
  {
    label: 'remote remove with branch.main.pushRemote alone',
    prepare: withTrackingRef(`${ORIGIN}${PUSH_REMOTE_MAIN}`),
    ...removeOrigin,
  },
  {
    label: 'remote remove with a branch pushing to it and tracking another',
    prepare: withTrackingRef(
      `${ORIGIN}[remote "other"]\n\turl = /b\n[branch "main"]\n\tremote = other\n\tmerge = refs/heads/main\n\tpushRemote = origin\n`,
    ),
    ...removeOrigin,
  },
  {
    label: 'remote remove under a held lock, a branch only pushing to the remote',
    prepare: withTrackingRef(`${HELD_NO_WAIT}${ORIGIN}${PUSH_REMOTE_MAIN}`, holdLock),
    ...removeOrigin,
  },
  {
    label: 'remote remove with remote.pushDefault',
    prepare: withTrackingRef(`${ORIGIN}${PUSH_DEFAULT}`),
    ...removeOrigin,
  },
  {
    label: 'remote rename with push remotes on a tracking and another branch',
    prepare: withTrackingRef(`${ORIGIN}${PUSHERS}`),
    ...renameOrigin,
  },
  {
    label: 'remote rename with remote.pushDefault',
    prepare: withTrackingRef(`${ORIGIN}${PUSH_DEFAULT}`),
    ...renameOrigin,
  },
  {
    label: 'remote remove with remote.pushDefault held twice',
    prepare: withTrackingRef(`${ORIGIN}${PUSH_DEFAULT_TWICE}`),
    ...removeOrigin,
  },
  {
    label: 'remote rename with remote.pushDefault held twice',
    prepare: withTrackingRef(`${ORIGIN}${PUSH_DEFAULT_TWICE}`),
    ...renameOrigin,
  },
  {
    label: 'remote remove with remote.pushDefault naming the remote before another',
    prepare: withTrackingRef(`${ORIGIN}${PUSH_DEFAULT}\tpushDefault = other\n`),
    ...removeOrigin,
  },
  {
    label: 'remote remove with branch.main.pushRemote held twice',
    prepare: withTrackingRef(`${ORIGIN}${PUSH_REMOTE_MAIN}\tpushRemote = origin\n`),
    ...removeOrigin,
  },
  {
    label: 'remote rename with branch.main.remote held twice and a push default',
    prepare: withTrackingRef(`${ORIGIN}${TRACKING_MAIN}\tremote = origin\n${PUSH_DEFAULT}`),
    ...renameOrigin,
  },
  {
    label: 'remote rename with branch.main.pushRemote held twice and a push default',
    prepare: withTrackingRef(
      `${ORIGIN}${TRACKING_MAIN}\tpushRemote = origin\n\tpushRemote = origin\n${PUSH_DEFAULT}`,
    ),
    ...renameOrigin,
  },
  {
    label: 'remote rename with branch.main.pushRemote held twice, the last another remote',
    prepare: withTrackingRef(`${ORIGIN}${PUSH_REMOTE_MAIN}\tpushRemote = other\n`),
    ...renameOrigin,
  },
  {
    label: 'remote rename refused at a branch that sorts between two others',
    prepare: withTrackingRef(
      `${ORIGIN}[branch "z"]\n\tremote = origin\n[branch "b"]\n\tremote = origin\n\tremote = origin\n[branch "a"]\n\tpushRemote = origin\n[branch "B"]\n\tremote = origin\n`,
    ),
    ...renameOrigin,
  },
  {
    label: 'remote rename onto a name whose ref exists',
    prepare: withTrackingRef(`${ORIGIN}${TRACKING_MAIN}${PUSH_DEFAULT}`, async (dir) => {
      const id = git(dir, 'hash-object', '-w', 'blob').trim();
      git(dir, '-c', 'core.logAllRefUpdates=false', 'update-ref', 'refs/remotes/upstream/main', id);
    }),
    ...renameOrigin,
  },
  {
    label: 'remote rename of a remote whose refspec maps no tracking ref',
    prepare: withTrackingRef(
      `[remote "origin"]\n\turl = /a\n\tfetch = +refs/heads/*:refs/other/*\n${PUSH_REMOTE_MAIN}${PUSH_DEFAULT}`,
    ),
    ...renameOrigin,
  },
  {
    label: 'remote remove with remote.pushDefault in config.worktree',
    prepare: withTrackingRef(ORIGIN, worktreePushDefault('origin')),
    ...removeOrigin,
  },
  {
    label: 'remote rename with remote.pushDefault in config.worktree',
    prepare: withTrackingRef(ORIGIN, worktreePushDefault('origin')),
    ...renameOrigin,
  },
  {
    label: 'remote remove with the local push default naming it under another in config.worktree',
    prepare: withTrackingRef(`${ORIGIN}${PUSH_DEFAULT}`, worktreePushDefault('other')),
    ...removeOrigin,
  },
  {
    label: 'remote remove with another local push default under config.worktree naming it',
    prepare: withTrackingRef(
      `${ORIGIN}[remote]\n\tpushDefault = other\n`,
      worktreePushDefault('origin'),
    ),
    ...removeOrigin,
  },
];

const refsOf = (dir: string): string => git(dir, 'for-each-ref');

const PUSHED_RENAME = { from: 'origin', to: 'upstream' };

interface Pushing {
  readonly dir: string;
  /** The directory holding the bare `peer.git` this copy pushes to. */
  readonly served: string;
}

/** Two copies of one committed branch, each pushing to its own empty bare repository:
 *  git over its path, tsgit through `git http-backend`. */
const pushingPair = async (): Promise<{ readonly peer: Pushing; readonly ours: Pushing }> => {
  const base = await copyOfTemplate(async (dir) => {
    await appendConfig(dir, `${USER}${TRACKING_MAIN}${PUSH_DEFAULT}`);
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'pushed');
  });
  const pushing = async (url?: string): Promise<Pushing> => {
    const dir = await copyOfTemplate(async (copy) => {
      await cp(base, copy, { recursive: true });
    });
    const served = `${dir}-served`;
    const bare = path.join(served, 'peer.git');
    git(dir, 'init', '-q', '--bare', '-b', 'main', bare);
    git(bare, 'config', 'http.receivepack', 'true');
    git(dir, 'remote', 'add', PUSHED_RENAME.from, url ?? bare);
    return { dir, served };
  };
  return { peer: await pushing(), ours: await pushing('https://example.com/peer.git') };
};

/** Moves the config to `target`, under `.git`, and leaves a link with `text` in its place. */
const linkedTo =
  (target: string, text: string = target): Prepare =>
  async (dir) => {
    const moved = path.join(dir, '.git', target);
    await mkdir(path.dirname(moved), { recursive: true });
    await cp(configOf(dir), moved);
    await rm(configOf(dir));
    await symlink(text, configOf(dir));
  };

const linkChain =
  (links: number): Prepare =>
  async (dir) => {
    await linkedTo('real-config', 'hop-1')(dir);
    for (let hop = 1; hop < links; hop += 1) {
      const next = hop + 1 === links ? 'real-config' : `hop-${hop + 1}`;
      await symlink(next, path.join(dir, '.git', `hop-${hop}`));
    }
  };

const throughALinkedDirectory: Prepare = async (dir) => {
  await linkedTo('other/x', 'l/../x')(dir);
  await mkdir(path.join(dir, '.git', 'other', 'sub'));
  await symlink('other/sub', path.join(dir, '.git', 'l'));
};

const danglingTo =
  (target: string): Prepare =>
  async (dir) => {
    await rm(configOf(dir));
    await symlink(target, configOf(dir));
  };

const withMode =
  (mode: number): Prepare =>
  async (dir) => {
    await chmod(configOf(dir), mode);
  };

const missingConfig: Prepare = (dir) => rm(configOf(dir));

const LINK_ROWS: ReadonlyArray<Row> = [
  { label: 'a relative link', prepare: linkedTo('real/config'), ...grace },
  { label: 'a chain of two links', prepare: linkChain(2), ...grace },
  { label: 'a link through l/../x', prepare: throughALinkedDirectory, ...grace },
  { label: 'a dangling link', prepare: danglingTo('created'), ...grace },
  { label: 'five links', prepare: linkChain(5), ...grace },
  { label: 'six links', prepare: linkChain(6), ...grace },
];

const REFUSED_LINK_ROWS: ReadonlyArray<Row> = [
  { label: 'a link into a missing directory', prepare: danglingTo('gone/config'), ...grace },
  { label: 'a link to itself', prepare: danglingTo('config'), ...grace },
];

const MODE_ROWS: ReadonlyArray<Row> = [0o600, 0o664, 0o640, 0o755, 0o444].map((mode) => ({
  label: `a config of mode ${mode.toString(8)}`,
  prepare: withMode(mode),
  ...grace,
}));

const CONTENT_ROWS: ReadonlyArray<Row> = [
  { label: 'a set of the same value', prepare: configured(USER), ...set('user.name', 'Ada') },
  {
    label: 'a rename of an absent section',
    prepare: configured(USER),
    ...rename('absent', 'other'),
  },
  { label: 'a removal of an absent section', prepare: configured(USER), ...remove('absent') },
  {
    label: 'a rename of a section with no config',
    prepare: missingConfig,
    ...rename('absent', 'other'),
  },
  { label: 'a removal of a section with no config', prepare: missingConfig, ...remove('absent') },
];

describe.skipIf(!GIT_AVAILABLE)('config lock interop', () => {
  describe('Given a config lock and its timeout', () => {
    describe.each(WAIT_ROWS)('When both tools write over $label', (row) => {
      it(
        'Then tsgit ends and leaves the files as git does',
        async () => {
          // Arrange
          const sut = row.write;

          // Act
          const result = await bothSides({ ...row, write: sut });

          // Assert
          expect(result.ours).toEqual(result.peer);
        },
        ROW_TIMEOUT,
      );
    });

    describe.skipIf(IS_WINDOWS)('When both tools find a dangling link for a lock', () => {
      it(
        'Then both leave it and refuse',
        async () => {
          // Arrange
          const sut = grace.write;

          // Act
          const result = await bothSides({
            label: 'dangling',
            prepare: danglingLock,
            ...grace,
            write: sut,
          });

          // Assert
          expect(result.ours).toEqual(result.peer);
        },
        ROW_TIMEOUT,
      );
    });

    describe('When the lock goes while both tools wait for it', () => {
      it(
        'Then both write the same config',
        async () => {
          // Arrange
          const pair = await pairOf(held(LONG_WAIT));
          const release = (dir: string): void => {
            setTimeout(() => void rm(lockOf(dir), { force: true }), RELEASE_AFTER_MS);
          };
          const sut = configSet;

          // Act
          release(pair.peer);
          await gitAsync(pair.peer, 'config', 'user.name', 'Grace');
          release(pair.ours);
          await sut(openContext({ workDir: pair.ours }), { key: 'user.name', value: 'Grace' });

          // Assert
          expect(await treeOf(pair.ours)).toEqual(await treeOf(pair.peer));
        },
        ROW_TIMEOUT,
      );
    });

    describe('When both tools read a config whose timeout is bad', () => {
      it(
        'Then both answer the value',
        async () => {
          // Arrange
          const pair = await pairOf(configured(`[core]\n\tconfigLockTimeout = abc\n${USER}`));
          const sut = configGet;

          // Act
          const result = await sut(openContext({ workDir: pair.ours }), { key: 'user.name' });

          // Assert
          expect(`${result.value}\n`).toBe(git(pair.peer, 'config', 'user.name'));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a second fault beside a held lock', () => {
    describe.each(ORDER_ROWS)('When both tools run over $label', (row) => {
      it(
        'Then tsgit reports the fault git reports and leaves the same files',
        async () => {
          // Arrange
          const sut = row.write;

          // Act
          const result = await bothSides({ ...row, write: sut });

          // Assert
          expect(result.ours).toEqual(result.peer);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.skipIf(IS_WINDOWS)('Given a config reached through links', () => {
    describe.each(LINK_ROWS)('When both tools write through $label', (row) => {
      it(
        'Then both rewrite the same file and keep the same links',
        async () => {
          // Arrange
          const sut = row.write;

          // Act
          const result = await bothSides({ ...row, write: sut });

          // Assert
          expect(result.ours).toEqual(result.peer);
        },
        ROW_TIMEOUT,
      );
    });

    describe.each(REFUSED_LINK_ROWS)('When both tools write through $label', (row) => {
      it(
        'Then both refuse and change nothing',
        async () => {
          // Arrange
          const sut = row.write;

          // Act
          const result = await bothSides({ ...row, write: sut });

          // Assert
          expect(result.ours.fault === 'done').toBe(result.peer.fault === 'done');
          expect(result.ours.tree).toEqual(result.peer.tree);
        },
        ROW_TIMEOUT,
      );
    });

    describe('When the link leads past the repository roots', () => {
      it(
        'Then tsgit refuses and leaves the target',
        async () => {
          // Arrange
          const outside = path.join(root, 'outside-config');
          await writeFile(outside, USER);
          const dir = await copyOfTemplate(danglingTo('../../outside-config'));
          const sut = setConfigEntry;

          // Act
          const result = await tsgitFault(dir, (ctx) =>
            sut({ ctx, key: 'user.name', value: 'Grace' }),
          );

          // Assert
          expect(result).toBe('denied');
          expect(await readFile(outside, 'utf8')).toBe(USER);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.skipIf(IS_WINDOWS)('Given a config of a given mode', () => {
    describe.each(MODE_ROWS)('When both tools write over $label', (row) => {
      it(
        'Then both keep the mode on the new file',
        async () => {
          // Arrange
          const sut = row.write;

          // Act
          const result = await bothSides({ ...row, write: sut });

          // Assert
          expect(result.ours).toEqual(result.peer);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe.skipIf(!HONOURS_DIRECTORY_MODE)('Given a directory that cannot be written', () => {
    describe('When both tools write the config in it', () => {
      it(
        'Then both refuse and change nothing',
        async () => {
          // Arrange
          const readOnly: Prepare = (dir) => chmod(path.join(dir, '.git'), 0o555);
          const sut = grace.write;

          // Act
          const result = await bothSides({
            label: 'read-only',
            prepare: readOnly,
            ...grace,
            write: sut,
          });

          // Writable again before any assertion, so the suite can always be removed.
          const made = [copies, copies - 1].map((copy) => path.join(root, `copy-${copy}`, '.git'));
          await Promise.all(made.map((gitDir) => chmod(gitDir, 0o755)));

          // Assert
          expect(result.ours).toEqual(result.peer);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a config file in a directory that does not exist', () => {
    describe('When both tools write it', () => {
      it(
        'Then both refuse and create nothing',
        async () => {
          // Arrange
          const pair = await pairOf(async () => {});
          const sut = updateConfigFileEntries;

          // Act
          const peer = gitFault(pair.peer, [
            'config',
            '--file',
            'gone/config',
            'user.name',
            'Grace',
          ]);
          const ours = await tsgitFault(pair.ours, (ctx) =>
            sut(ctx, `${ctx.layout.workDir}/gone/config`, [
              { section: 'user', key: 'name', value: 'Grace' },
            ]),
          );

          // Assert
          expect(ours).toBe(peer);
          expect(await treeOf(pair.ours)).toEqual(await treeOf(pair.peer));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a config and a write that changes no value', () => {
    describe.each(CONTENT_ROWS)('When both tools run $label', (row) => {
      it(
        'Then both leave the same files and report the same fault',
        async () => {
          // Arrange
          const sut = row.write;

          // Act
          const result = await bothSides({ ...row, write: sut });

          // Assert
          expect(result.ours).toEqual(result.peer);
        },
        ROW_TIMEOUT,
      );
    });

    describe('When both tools unset an absent key', () => {
      it(
        'Then neither touches the file',
        async () => {
          // Arrange
          const absent = unset('user.email');
          const sut = absent.write;

          // Act
          const result = await bothSides({
            label: 'absent',
            prepare: configured(USER),
            args: absent.args,
            write: sut,
          });

          // Assert
          expect(result.ours.tree).toEqual(result.peer.tree);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a key held several times', () => {
    describe.each(SEVERAL_ROWS)('When both tools run $label', (row) => {
      it(
        'Then both refuse and leave the same config',
        async () => {
          // Arrange
          const sut = row.write;

          // Act
          const result = await bothSides({ ...row, write: sut });

          // Assert
          expect(result.ours.fault).toBe(result.peer.fault);
          expect(result.ours.tree['.git/config']).toBe(result.peer.tree['.git/config']);
          expect(result.ours.tree['.git/config.lock']).toBeUndefined();
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a remote with a tracking ref', () => {
    describe.each([...REMOTE_ROWS, ...PUSH_KEY_ROWS])('When both tools run $label', (row) => {
      it(
        'Then both report the same fault and leave the same refs and files',
        async () => {
          // Arrange
          const pair = await pairOf(row.prepare);
          const sut = row.write;

          // Act
          const peer = gitFault(pair.peer, row.args);
          const ours = await tsgitFault(pair.ours, sut);

          // Assert
          expect(ours).toBe(peer);
          expect(refsOf(pair.ours)).toBe(refsOf(pair.peer));
          expect(await treeOf(pair.ours)).toEqual(await treeOf(pair.peer));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a git directory with a held config lock and no HEAD', () => {
    describe('When both tools initialise over it', () => {
      it(
        'Then both refuse and leave the same files',
        async () => {
          // Arrange
          const prepare: Prepare = async (dir) => {
            await unborn(HELD_NO_WAIT)(dir);
            await holdLock(dir);
          };
          const sut = initOver.write;

          // Act
          const result = await bothSides({ label: 'init', prepare, ...initOver, write: sut });

          // Assert
          expect(result.ours).toEqual(result.peer);
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given a branch whose push default names a remote about to be renamed', () => {
    describe('When both tools rename it and then push naming no remote', () => {
      it(
        'Then both push to the renamed remote',
        async () => {
          // Arrange
          const pair = await pushingPair();
          await remoteRename(openContext({ workDir: pair.ours.dir }), PUSHED_RENAME);
          git(pair.peer.dir, 'remote', 'rename', PUSHED_RENAME.from, PUSHED_RENAME.to);
          __resetConfigCacheForTests();
          const ctx = {
            ...openContext({ workDir: pair.ours.dir }),
            transport: backendTransport(pair.ours.served),
          };
          const sut = push;

          // Act
          await sut(ctx);
          await gitAsync(pair.peer.dir, 'push', '-q');

          // Assert
          expect(refsOf(path.join(pair.ours.served, 'peer.git'))).toBe(
            refsOf(path.join(pair.peer.served, 'peer.git')),
          );
          expect(refsOf(pair.ours.dir)).toBe(refsOf(pair.peer.dir));
        },
        ROW_TIMEOUT,
      );
    });
  });

  describe('Given many writes of one config at once', () => {
    const keys = Array.from({ length: BURST }, (_, index) => `burst.k${index}`);
    const linesOf = async (dir: string): Promise<ReadonlyArray<string>> =>
      (await readFile(configOf(dir), 'utf8')).split('\n').sort();

    describe.each([
      { label: 'one repository object', prepare: configured(''), objects: 1 },
      { label: 'one object with a timeout of 0', prepare: configured(HELD_NO_WAIT), objects: 1 },
      {
        label: 'two repository objects that wait as long as it takes',
        prepare: configured(LONG_WAIT),
        objects: 2,
      },
    ])('When $label writes them', ({ prepare, objects }) => {
      it(
        'Then every key git writes in turn is in the file',
        async () => {
          // Arrange
          const pair = await pairOf(prepare);
          for (const key of keys) git(pair.peer, 'config', key, 'v');
          const contexts = Array.from({ length: objects }, () =>
            openContext({ workDir: pair.ours }),
          );
          const sut = configSet;

          // Act
          await Promise.all(
            keys.map((key, index) =>
              sut(contexts[index % objects] as Context, { key, value: 'v' }),
            ),
          );

          // Assert
          expect(await linesOf(pair.ours)).toEqual(await linesOf(pair.peer));
        },
        ROW_TIMEOUT,
      );
    });

    describe('When git writes in a row beside a row of tsgit writes', () => {
      it(
        'Then every write either tool reports is in the file',
        async () => {
          // Arrange
          const dir = await copyOfTemplate(async () => {});
          const ctx = openContext({ workDir: dir });
          const reportedOf = async (
            prefix: string,
            write: (key: string) => Promise<unknown>,
          ): Promise<ReadonlyArray<string>> => {
            const reported: string[] = [];
            for (let index = 0; index < BESIDE; index += 1) {
              const key = `${prefix}.k${index}`;
              const [outcome] = await Promise.allSettled([write(key)]);
              if (outcome.status === 'fulfilled') reported.push(`${key}=v`);
            }
            return reported;
          };
          const sut = configSet;

          // Act
          const [peer, ours] = await Promise.all([
            reportedOf('peer', (key) => gitAsync(dir, 'config', key, 'v')),
            reportedOf('ours', (key) => sut(ctx, { key, value: 'v' })),
          ]);

          // Assert
          const listed = git(dir, 'config', '--list', '--local').split('\n');
          expect(listed).toEqual(expect.arrayContaining([...peer, ...ours]));
          expect(peer.length).toBeGreaterThan(0);
          expect(ours.length).toBeGreaterThan(0);
        },
        ROW_TIMEOUT,
      );
    });
  });
});
