import { spawn } from 'node:child_process';
import * as nodePath from 'node:path';
import { encodeEscaped, hasEscapedBytes } from '../../domain/objects/encoding.js';
import type { HookRequest, HookResult, HookRunner } from '../../ports/hook-runner.js';
import { realFsOps } from './fs-operations.js';

/** Per-stream cap on captured hook output. Bounds a runaway hook. */
const MAX_HOOK_OUTPUT_BYTES = 1024 * 1024;
/** Conventional exit code for "command found but not executable". */
const NOT_EXECUTABLE_EXIT = 126;
const CHANGED_PATH_MESSAGE = 'cannot run the hook: a path holds a byte that is not UTF-8';
/** Exit code reported for a hook killed by a signal (e.g. an abort). */
const SIGNAL_KILLED_EXIT = 128;
/** `mode` bits marking a file executable by owner, group, or other. */
const EXECUTABLE_BITS = 0o111;

/** Minimal `stat` result `NodeHookRunner` consumes. */
interface HookStat {
  readonly mode: number;
  isFile(): boolean;
}

/** Minimal readable-stream surface — a hook's stdout / stderr. */
interface HookReadable {
  on(event: 'data', listener: (chunk: Buffer) => void): void;
}

/** Minimal writable surface — a hook's stdin. */
interface HookWritable {
  on(event: 'error', listener: () => void): void;
  end(data: Uint8Array): void;
}

/** Minimal child-process surface `NodeHookRunner` consumes. */
interface HookChild {
  readonly stdout: HookReadable;
  readonly stderr: HookReadable;
  readonly stdin: HookWritable;
  on(event: 'error', listener: (err: Error) => void): void;
  on(event: 'close', listener: (code: number | null) => void): void;
  kill(): void;
}

/**
 * Injectable process / filesystem surface. Production uses the Node builtins;
 * unit tests inject a fake so every branch is exercised deterministically
 * without spawning a real process (mirrors `FsOperations`).
 */
export interface HookRunnerOps {
  readonly stat: (path: string) => Promise<HookStat>;
  readonly spawn: (
    command: string,
    args: ReadonlyArray<string>,
    options: { readonly cwd: string; readonly env: NodeJS.ProcessEnv },
  ) => HookChild;
}

/** Production ops: the file system adapter's stat and the real `node:child_process` spawn. */
export const realHookRunnerOps: HookRunnerOps = { stat: realFsOps.stat, spawn };

/** Length-bounded accumulator for a child process's stdout / stderr. */
class BoundedBuffer {
  private readonly chunks: Buffer[] = [];
  private size = 0;

  append(chunk: Buffer): void {
    // `subarray` clamps to the chunk length, so a generous end is harmless;
    // `Math.max(0, …)` keeps it non-negative once the cap is reached.
    const slice = chunk.subarray(0, Math.max(0, MAX_HOOK_OUTPUT_BYTES - this.size));
    this.chunks.push(slice);
    this.size += slice.length;
  }

  value(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

/**
 * Node `HookRunner`: resolves `${hooksDir}/${name}` and, when it exists and is
 * executable, spawns it via `node:child_process`. The hook inherits the
 * process environment plus `GIT_DIR` / `GIT_INDEX_FILE`, runs with `cwd` at the
 * working tree, and its output is captured (bounded). Never rejects for a
 * non-zero exit.
 */
export class NodeHookRunner implements HookRunner {
  private readonly isWindows: boolean;
  private readonly ops: HookRunnerOps;

  constructor(
    platform: NodeJS.Platform = process.platform,
    ops: HookRunnerOps = realHookRunnerOps,
  ) {
    this.isWindows = platform === 'win32';
    this.ops = ops;
  }

  async run(request: HookRequest): Promise<HookResult> {
    const scriptPath = scriptPathOf(request);
    if (!(await this.isRunnable(scriptPath))) return { kind: 'skipped' };
    if (spawnWouldChangePath(scriptPath, request)) return notStarted(CHANGED_PATH_MESSAGE);
    return spawnHook(this.ops.spawn, scriptPath, request);
  }

  /** Whether `run` would execute this hook: the same check `run` applies before spawning. */
  find(lookup: Pick<HookRequest, 'name' | 'hooksDir'>): Promise<boolean> {
    return this.isRunnable(scriptPathOf(lookup));
  }

  /**
   * A hook is runnable when it is a regular file that is executable. Windows
   * has no executable bit, so any regular file qualifies (see R-068).
   */
  private async isRunnable(scriptPath: string): Promise<boolean> {
    let mode: number;
    let isFile: boolean;
    try {
      const stats = await this.ops.stat(scriptPath);
      mode = stats.mode;
      isFile = stats.isFile();
    } catch {
      return false;
    }
    if (!isFile) return false;
    return this.isWindows || (mode & EXECUTABLE_BITS) !== 0;
  }
}

const scriptPathOf = (lookup: Pick<HookRequest, 'name' | 'hooksDir'>): string =>
  nodePath.join(lookup.hooksDir, lookup.name);

/**
 * Node spells an escaped byte U+FFFD when it spawns, so the hook would start in, or from,
 * another directory when one has that name.
 */
const spawnWouldChangePath = (scriptPath: string, { workDir, gitDir }: HookRequest): boolean =>
  [scriptPath, workDir, gitDir].some((path) => hasEscapedBytes(path));

const notStarted = (stderr: string): HookResult => ({
  kind: 'ran',
  exitCode: NOT_EXECUTABLE_EXIT,
  stdout: '',
  stderr,
});

const spawnHook = (
  spawnFn: HookRunnerOps['spawn'],
  scriptPath: string,
  request: HookRequest,
): Promise<HookResult> =>
  new Promise<HookResult>((resolve) => {
    const child = spawnFn(scriptPath, request.args, {
      cwd: request.workDir,
      env: {
        ...process.env,
        GIT_DIR: request.gitDir,
        GIT_INDEX_FILE: `${request.gitDir}/index`,
      },
    });
    const stdout = new BoundedBuffer();
    const stderr = new BoundedBuffer();
    child.stdout.on('data', (chunk: Buffer) => {
      stdout.append(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr.append(chunk);
    });
    const signal = request.signal;
    const onAbort = (): void => {
      child.kill();
    };
    signal?.addEventListener('abort', onAbort);
    if (signal?.aborted === true) child.kill();
    // `error` and `close` can both fire on a failed spawn; `resolve` is
    // idempotent, so the first result wins and any second call is a no-op.
    const finish = (result: HookResult): void => {
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    child.on('error', (err) => {
      finish(notStarted(String(err)));
    });
    child.on('close', (code) => {
      finish({
        kind: 'ran',
        exitCode: code ?? SIGNAL_KILLED_EXIT,
        stdout: stdout.value(),
        stderr: stderr.value(),
      });
    });
    // A hook that exits before draining stdin makes the write fail with EPIPE;
    // closing stdin early is the hook's prerogative, not an error we surface.
    child.stdin.on('error', () => {});
    child.stdin.end(encodeEscaped(request.stdin));
  });
