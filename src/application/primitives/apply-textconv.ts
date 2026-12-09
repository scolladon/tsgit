import { textconvFailed } from '../../domain/commands/error.js';
import type { CommandRequest, CommandRunner } from '../../ports/command-runner.js';
import type { Context } from '../../ports/context.js';
import { removeIgnoringMissing, stageTempFile, withCause } from './internal/stage-temp-file.js';
import { getSpawnCwd } from './path-layout.js';

const EMPTY = new Uint8Array(0);
/** git's `mkdtemp` template for a textconv input directory. */
const STAGING_DIRECTORY_STEM = 'git-blob-';
const POSIX_SHELL = 'sh';
/** The characters that make git's `prepare_shell_cmd` run a command through the shell. */
const SHELL_METACHARACTERS = /[|&;<>()$`\\"' \t\n*?[#~=%]/;

/** The blob staged for a driver: its file, and the directory only it lives in. */
interface StagedBlob {
  readonly file: string;
  readonly directory: string;
}

const basenameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** git's `prepare_temp_file`: the blob under its own basename in a fresh directory. */
const stageBlob = async (ctx: Context, path: string, content: Uint8Array): Promise<StagedBlob> => {
  const name = basenameOf(path);
  const file = await stageTempFile(
    ctx,
    `${ctx.layout.gitDir}/${STAGING_DIRECTORY_STEM}`,
    content,
    `/${name}`,
  );
  return { file, directory: file.slice(0, file.length - name.length - 1) };
};

/** The failure of removing the staged blob, if any: git's `delete_tempfile` only warns about it. */
const removalFailureOf = async (
  ctx: Context,
  { file, directory }: StagedBlob,
): Promise<unknown> => {
  try {
    await removeIgnoringMissing(ctx, file);
    await removeIgnoringMissing(ctx, directory);
    return undefined;
  } catch (failure) {
    return failure;
  }
};

/** As in git, the driver's own failure is the one reported; a removal failure travels as its `cause`. */
const discardThenRethrow = async (
  ctx: Context,
  staged: StagedBlob,
  failure: unknown,
): Promise<never> => {
  const removal = await removalFailureOf(ctx, staged);
  throw removal === undefined ? failure : withCause(failure, removal);
};

/** git's `prepare_shell_cmd`: the shell only for a command that needs one, else the program itself. */
const invocationOf = (command: string, file: string): Pick<CommandRequest, 'command' | 'args'> =>
  SHELL_METACHARACTERS.test(command)
    ? { command: POSIX_SHELL, args: ['-c', `${command} "$@"`, command, file] }
    : { command, args: [file] };

/** Runs the driver over the staged `file`, which it takes as its one argument. */
const convert = async (
  ctx: Context,
  runner: CommandRunner,
  command: string,
  file: string,
): Promise<Uint8Array> => {
  const result = await runner.run({
    ...invocationOf(command, file),
    cwd: getSpawnCwd(ctx.layout),
    env: { GIT_DIR: ctx.layout.gitDir },
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
  });
  if (result.exitCode !== 0) throw textconvFailed(command, result.exitCode);
  return result.stdout ?? EMPTY;
};

/**
 * Run a textconv driver over `content`, returning the transformed bytes.
 *
 * As git does, the driver gets ONE argument: the blob staged under the basename of
 * `path` in a fresh `git-blob-XXXXXX` directory, so a repository path holding a
 * space or a shell character never reaches its command line. The result is read
 * from `result.stdout`; no stdin is sent. The directory lives under `gitDir` —
 * the `FileSystem` port has no system temp directory — and is removed afterwards,
 * whatever the driver did.
 *
 * A non-zero exit, or an empty command that cannot run, throws `TEXTCONV_FAILED` —
 * git's run_textconv errors and the diff dies. A missing `result.stdout` (defensive
 * — a real driver always writes it) is an empty result.
 */
export const applyTextconv = async (
  ctx: Context,
  runner: CommandRunner,
  command: string,
  content: Uint8Array,
  path: string,
): Promise<Uint8Array> => {
  // git's start_command on an empty argv fails before any temp file exists.
  if (command === '') throw textconvFailed(command);
  const staged = await stageBlob(ctx, path, content);
  let converted: Uint8Array;
  try {
    converted = await convert(ctx, runner, command, staged.file);
  } catch (failure) {
    return discardThenRethrow(ctx, staged, failure);
  }
  // The `Context` has no warning channel for what git warns about: a leftover does not fail a driver that ran.
  await removalFailureOf(ctx, staged);
  return converted;
};
