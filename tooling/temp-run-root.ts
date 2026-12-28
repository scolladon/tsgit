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

const failureOf = async (action: Promise<unknown>): Promise<unknown> => {
  try {
    await action;
    return undefined;
  } catch (err) {
    return err;
  }
};

/**
 * `fs.rm` refuses a directory without owner permissions and a path longer than
 * PATH_MAX; the system tools remove both once the permissions are back. A failed
 * `chmod` proves nothing: another run may have deleted entries under it. Nor does
 * the `rm` after it: some exit 0 on a root they cannot reach. The root itself tells.
 */
const removeWithSystemTools = async (root: string, firstError: unknown): Promise<void> => {
  const chmodError = await failureOf(execFileAsync('chmod', ['-R', 'u+rwX', root]));
  const rmError = await failureOf(execFileAsync('rm', ['-rf', root]));
  if (rmError === undefined && chmodError === undefined) return;
  const lookupError = rmError === undefined ? await failureOf(lstat(root)) : undefined;
  if (errorCode(lookupError) === 'ENOENT') return;
  const reasons = [rmError, lookupError, chmodError]
    .filter((err) => err !== undefined)
    .map(reasonOf);
  throw new Error(`could not remove ${root}: ${reasons.join('; ')}`, { cause: firstError });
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
