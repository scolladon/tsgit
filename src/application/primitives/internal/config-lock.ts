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
import { TsgitError } from '../../../domain/error.js';
import { encodeEscaped } from '../../../domain/objects/encoding.js';
import type { Context, Session } from '../../../ports/context.js';
import { withLockFile } from '../atomic-write.js';
import { invalidateConfigCache } from '../config-read.js';
import { readEscapedText } from './escaped-text-file.js';

export interface ConfigEdit {
  readonly before: string;
  /** `undefined`: the edit had nothing to write, and the file was left alone. */
  readonly after: string | undefined;
}

/**
 * Read the raw config text; a missing file yields `''` (not an error). Other
 * failures (permission denied, disk error) propagate — matching `config-read`,
 * only `FILE_NOT_FOUND` is swallowed. Shared with the config writers.
 */
export const readConfigText = async (ctx: Context, path: string): Promise<string> => {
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

const editUnderLock = (
  ctx: Context,
  path: string,
  edit: (text: string) => string | undefined,
): Promise<ConfigEdit> =>
  withLockFile(ctx, path, configLocked, async (commit) => {
    const before = await readConfigText(ctx, path);
    const after = edit(before);
    if (after !== undefined) {
      await commit(encodeEscaped(after));
      invalidateConfigCache(ctx);
    }
    return { before, after };
  });

export const editConfigFile = (
  ctx: Context,
  path: string,
  edit: (text: string) => string | undefined,
): Promise<ConfigEdit> => inTurn(turnsOf(ctx.session), path, () => editUnderLock(ctx, path, edit));
