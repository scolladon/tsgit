/** A superproject whose submodule name holds a byte that is not UTF-8, its clones, and the state a command leaves. */
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { expect } from 'vitest';
import { createNodeContext } from '../../src/adapters/node/node-adapter.js';
import type { Context } from '../../src/ports/context.js';
import { backendTransport } from './http-backend-transport.js';
import { GIT_SPAWN_TIMEOUT_MS, runGit } from './interop-helpers.js';
import { commitAll, DATED_ENV, git, gitlink, write } from './rebase-patch-fixtures.js';

export const RAW_NAME = 's\uDCE9';
const REPLACED = 's\uFFFD';
const PEER_URL = 'http://peer.example/up/.git';
export const gitmodules = (url: string): Buffer =>
  Buffer.from(`[submodule "s\xe9"]\n\tpath = m\n\turl = ${url}\n`, 'latin1');
/** macOS refuses to compile a raw byte as a regular expression in a UTF-8 locale. */
export const ENV: NodeJS.ProcessEnv = { ...DATED_ENV, LC_ALL: 'C' };

const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'tsgit-raw-submodule-')));
export const upstream = path.join(root, 'up');
const superproject = path.join(root, 'super');
let made = 0;

const PEER_ARGS = [
  '-c',
  `url.${upstream}.insteadOf=${PEER_URL}`,
  '-c',
  'protocol.file.allow=always',
];

/** git's exit code for `args`, run in `dir` with the peer reached by its path. */
export const gitExitOf = (dir: string, ...args: ReadonlyArray<string>): number | null =>
  spawnSync('git', [...PEER_ARGS, '-C', dir, ...args], { env: ENV, timeout: GIT_SPAWN_TIMEOUT_MS })
    .status;

export const theirs = (dir: string, ...args: ReadonlyArray<string>): void => {
  expect(gitExitOf(dir, ...args)).toBe(0);
};

/** A clone of the superproject, which already holds the module directory of the lossy name. */
export const freshClone = (): string => {
  made += 1;
  const dir = path.join(root, `clone-${made}`);
  runGit(['clone', '-q', superproject, dir], { env: ENV });
  write(dir, `.git/modules/${REPLACED}/keep`, 'k\n');
  return dir;
};

export const contextOf = (dir: string): Context => ({
  ...createNodeContext({ workDir: dir }),
  transport: backendTransport(root),
});

const latin1Of = (file: string | Buffer): string | undefined =>
  existsSync(file) ? readFileSync(file, 'latin1') : undefined;

/** The names in `dir` by their bytes, one Latin-1 character each. */
const namesIn = (dir: string): ReadonlyArray<string> | undefined =>
  existsSync(dir)
    ? readdirSync(dir, { encoding: 'buffer' })
        .map((name) => name.toString('latin1'))
        .sort()
    : undefined;

/** `config` without the line of `key`; the whole of it when there is no key. */
const configWithout = (config: string | undefined, key: string | undefined): string | undefined =>
  config
    ?.split('\n')
    .filter((line) => key === undefined || !line.startsWith(`\t${key} = `))
    .join('\n');

export const stateOf = (dir: string, skippedKey?: string) => {
  const module = Buffer.from(path.join(dir, '.git/modules/s\xe9/'), 'latin1');
  const inModule = (file: string): Buffer => Buffer.concat([module, Buffer.from(file)]);
  return {
    modules: namesIn(path.join(dir, '.git/modules')),
    replaced: namesIn(path.join(dir, '.git/modules', REPLACED)),
    moduleHead: latin1Of(inModule('HEAD')),
    moduleConfig: configWithout(latin1Of(inModule('config')), skippedKey),
    config: latin1Of(path.join(dir, '.git/config')),
    gitmodules: latin1Of(path.join(dir, '.gitmodules')),
    gitfile: latin1Of(path.join(dir, 'm/.git')),
    checkout: namesIn(path.join(dir, 'm')),
    status: git(dir, 'status', '--porcelain'),
  };
};

export const seedSuperproject = (): void => {
  for (const dir of [upstream, superproject]) runGit(['init', '-q', '-b', 'main', dir]);
  write(upstream, 'a.txt', 'hi\n');
  commitAll(upstream, 'up');
  mkdirSync(path.join(superproject, 'm'));
  gitlink(superproject, 'm', git(upstream, 'rev-parse', 'HEAD').trim());
  writeFileSync(path.join(superproject, '.gitmodules'), gitmodules(PEER_URL));
  git(superproject, 'add', '.gitmodules');
  git(superproject, 'commit', '-q', '-m', 'super');
};

export const removeSites = (): void => {
  rmSync(root, { recursive: true, force: true });
};
