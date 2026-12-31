/**
 * Edits one config file under the lock of that file: the text is read, edited
 * and renamed into place while `<path>.lock` is held, so an edit never writes
 * over one it has not read.
 *
 * @writes
 *   surface: config
 *   kind:    readback-only
 *   format:  git-config-text
 */
import { parseConfigKey } from '../../../domain/commands/config-key.js';
import { configBadNumericValue } from '../../../domain/commands/error.js';
import {
  GIT_C_INT_MAX,
  GIT_C_INT_MIN,
  parseGitInt,
  parseIniSections,
} from '../../../domain/config/config-ini.js';
import { operationAborted, TsgitError } from '../../../domain/error.js';
import { encodeEscaped } from '../../../domain/objects/encoding.js';
import type { Context, Session } from '../../../ports/context.js';
import { type CreateLock, tryCreateLock, withLockFile } from '../atomic-write.js';
import { invalidateConfigCache } from '../config-read.js';
import { getAllConfigValues, resolveConfigScopePath } from '../config-scoped-read.js';
import { configFileTarget } from './config-file-target.js';
import { collectValues } from './config-key.js';
import { readEscapedText } from './escaped-text-file.js';
import { layoutFailsAcceptance } from './layout-verdict.js';

export interface ConfigEdit {
  readonly before: string;
  /** `undefined`: the edit had nothing to write, and the file was left alone. */
  readonly after: string | undefined;
}

/**
 * Read the raw config text; a missing file yields `''` (not an error). Other
 * failures (permission denied, disk error) propagate — matching `config-read`,
 * only `FILE_NOT_FOUND` is swallowed.
 */
const readConfigText = async (ctx: Context, path: string): Promise<string> => {
  try {
    return await readEscapedText(ctx, path);
  } catch (err) {
    if (err instanceof TsgitError && err.data.code === 'FILE_NOT_FOUND') return '';
    throw err;
  }
};

const configLocked = (lockPath: string): TsgitError =>
  new TsgitError({ code: 'RESOURCE_LOCKED', resource: 'config', path: lockPath });

/** The last call queued for each path. */
export type Turns = Map<string, Promise<unknown>>;

/**
 * Runs `work` once every call queued before it for `path` has ended, refused
 * or not, so calls of one process do not meet each other's lock.
 */
export const inTurn = <T>(turns: Turns, path: string, work: () => Promise<T>): Promise<T> => {
  const result = (turns.get(path) ?? Promise.resolve()).then(work);
  const release = (): void => {
    if (turns.get(path) === ended) turns.delete(path);
  };
  const ended: Promise<void> = result.then(release, release);
  turns.set(path, ended);
  return result;
};

const sessionTurns = new WeakMap<Session, Turns>();

const turnsOf = (session: Session): Turns => {
  const turns = sessionTurns.get(session) ?? new Map();
  sessionTurns.set(session, turns);
  return turns;
};

const DEFAULT_LOCK_TIMEOUT_MS = 1000;
const MAX_STEP_MS = 1000;
/** git spreads each wait around its step, so that waiters do not retry together. */
const LOWEST_JITTER = 0.75;
const JITTER_SPREAD = 0.5;

const TIMEOUT_KEY = 'core.configlocktimeout';

interface TimeoutSetting {
  readonly value: string | null;
  readonly source: string;
}

/** git's `git_config_int`: a value outside the C `int` grammar or range is fatal. */
const timeoutOf = ({ value, source }: TimeoutSetting): number => {
  const text = value ?? '';
  const parsed = parseGitInt(text);
  if (!parsed.ok) throw configBadNumericValue(TIMEOUT_KEY, source, text, parsed.reason);
  if (parsed.value < GIT_C_INT_MIN || parsed.value > GIT_C_INT_MAX) {
    throw configBadNumericValue(TIMEOUT_KEY, source, text, 'out of range');
  }
  return parsed.value;
};

/** For a layout with no local scope to read, as when `init` writes over a standing config. */
const lastSettingInFile = async (
  ctx: Context,
  path: string,
): Promise<TimeoutSetting | undefined> => {
  const sections = parseIniSections(await readConfigText(ctx, path), path);
  const last = collectValues(sections, parseConfigKey(TIMEOUT_KEY)).at(-1);
  return last === undefined ? undefined : { value: last.value, source: path };
};

const lastSetting = async (
  settings: Context,
  path: string,
): Promise<TimeoutSetting | undefined> => {
  if (layoutFailsAcceptance(settings.layout)) return lastSettingInFile(settings, path);
  const { values } = await getAllConfigValues({ ctx: settings, key: TIMEOUT_KEY });
  const last = values.at(-1);
  if (last === undefined) return undefined;
  return { value: last.value, source: await resolveConfigScopePath(settings, last.scope) };
};

/** A malformed file counts as holding no key, so that the edit reports it in its own words. */
const lockTimeoutMs = async (settings: Context, path: string): Promise<number> => {
  try {
    const setting = await lastSetting(settings, path);
    return setting === undefined ? DEFAULT_LOCK_TIMEOUT_MS : timeoutOf(setting);
  } catch (err) {
    if (err instanceof TsgitError && err.data.code === 'CONFIG_PARSE_ERROR') {
      return DEFAULT_LOCK_TIMEOUT_MS;
    }
    throw err;
  }
};

const pause = (ms: number, signal: AbortSignal | undefined): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(operationAborted());
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(operationAborted());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

/** A negative timeout sets no limit. */
const isExpired = (startedAt: number, timeoutMs: number): boolean =>
  timeoutMs >= 0 && Date.now() - startedAt >= timeoutMs;

const stepAfter = (attempt: number): number =>
  Math.min(attempt * attempt, MAX_STEP_MS) * (LOWEST_JITTER + Math.random() * JITTER_SPREAD);

/** Tries the lock until it is free or `timeoutMs` has passed since `startedAt`. */
const waitingLock =
  (startedAt: number, timeoutMs: number): CreateLock =>
  async (ctx, lockPath) => {
    for (let attempt = 1; !(await tryCreateLock(ctx, lockPath)); attempt += 1) {
      if (isExpired(startedAt, timeoutMs)) return false;
      await pause(stepAfter(attempt), ctx.signal);
    }
    return true;
  };

const PERMISSION_BITS = 0o7777;

/** `path` follows links, so this is the mode of the file git opened; a new file has none to keep. */
const modeToKeep = async (ctx: Context, path: string): Promise<number | undefined> => {
  try {
    return (await ctx.fs.stat(path)).mode & PERMISSION_BITS;
  } catch (err) {
    if (err instanceof TsgitError && err.data.code === 'FILE_NOT_FOUND') return undefined;
    throw err;
  }
};

/** The path a caller named, and the file a write of it goes to. */
interface LockedFile {
  readonly given: string;
  readonly target: string;
}

/** What a change makes of the text read under the lock, with whatever else it found there. */
type ConfigChange = Pick<ConfigEdit, 'after'>;

const changeUnderLock = <T extends ConfigChange>(
  ctx: Context,
  { given, target }: LockedFile,
  change: (text: string) => T,
  createLock: CreateLock,
): Promise<T> =>
  withLockFile(
    ctx,
    target,
    configLocked,
    async (commit) => {
      const changed = change(await readConfigText(ctx, target));
      if (changed.after !== undefined) {
        await commit(encodeEscaped(changed.after), await modeToKeep(ctx, given));
        invalidateConfigCache(ctx);
      }
      return changed;
    },
    createLock,
  );

/** Changes the file at `path` under its lock, and answers what `change` did. */
export const changeConfigFile = <T extends ConfigChange>(
  ctx: Context,
  path: string,
  change: (text: string) => T,
  settings: Context = ctx,
): Promise<T> => {
  // The wait counts from the call, so calls queued behind a held lock do not add up their waits.
  const startedAt = Date.now();
  return inTurn(turnsOf(ctx.session), path, async () => {
    const createLock = waitingLock(startedAt, await lockTimeoutMs(settings, path));
    const file = { given: path, target: await configFileTarget(ctx, path) };
    return changeUnderLock(ctx, file, change, createLock);
  });
};

/** {@link changeConfigFile} for an edit that has only a text to give. */
export const editConfigFile = (
  ctx: Context,
  path: string,
  edit: (text: string) => string | undefined,
  settings: Context = ctx,
): Promise<ConfigEdit> =>
  changeConfigFile(ctx, path, (before) => ({ before, after: edit(before) }), settings);
