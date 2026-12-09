import { substituteDriverPlaceholders } from '../../domain/attributes/index.js';
import type { ContentMergeResult, MergeLabels } from '../../domain/merge/index.js';
import type { FilePath } from '../../domain/objects/object-id.js';
import type { CommandRunner } from '../../ports/command-runner.js';
import type { Context } from '../../ports/context.js';
import { removeIgnoringMissing, stageTempFile } from './internal/stage-temp-file.js';
import { getSpawnCwd } from './path-layout.js';

const EMPTY = new Uint8Array(0);

export interface MergeDriverInput {
  /** The configured driver command line, with `%O %A %B %L %P %S %X %Y` placeholders. */
  readonly command: string;
  /** Ancestor (`%O`) content; `undefined` for an add/add merge — written as an empty file. */
  readonly base: Uint8Array | undefined;
  /** Ours (`%A`) content — seeded into the output file the driver overwrites. */
  readonly ours: Uint8Array;
  /** Theirs (`%B`) content. */
  readonly theirs: Uint8Array;
  /** The repo-relative pathname (`%P`). */
  readonly path: FilePath;
  /** The conflict-marker length (`%L`). */
  readonly markerSize: number;
  /** The base / ours / theirs conflict labels (`%S` / `%X` / `%Y`). */
  readonly labels: MergeLabels;
}

const TEMP_STEM = '.merge_file_';

/**
 * Run an external merge driver as git's `ll_ext_merge` does: write the three
 * versions to `.merge_file_<random>` files at the work-tree top (created
 * exclusively), substitute their relative names for `%O %A %B` (the output
 * file is the seeded `ours` copy), run the command there via the
 * `CommandRunner`, then read the output back. Exit `0` ⇒ clean; non-zero ⇒ the
 * driver left an unresolved conflict. Temp files are always removed.
 *
 * Relative names carry no shell character, so a repository path holding a
 * space or a metacharacter never reaches the driver's command line.
 */
export const runMergeDriver = async (
  ctx: Context,
  runner: CommandRunner,
  input: MergeDriverInput,
): Promise<ContentMergeResult> => {
  const top = getSpawnCwd(ctx.layout);
  const staged: string[] = [];
  try {
    const [o, a, b] = await stageVersions(ctx, top, staged, [
      input.base ?? EMPTY,
      input.ours,
      input.theirs,
    ]);
    const command = substituteDriverPlaceholders(input.command, {
      O: o,
      A: a,
      B: b,
      L: String(input.markerSize),
      P: input.path,
      S: input.labels.base,
      X: input.labels.ours,
      Y: input.labels.theirs,
    });
    const { exitCode } = await runner.run({
      command,
      cwd: top,
      env: { GIT_DIR: ctx.layout.gitDir },
      ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
    });
    const merged = await ctx.fs.read(`${top}/${a}`);
    return exitCode === 0
      ? { status: 'clean', bytes: merged }
      : { status: 'conflict', conflictType: 'content', markedBytes: merged };
  } finally {
    await Promise.all(staged.map((path) => removeIgnoringMissing(ctx, path)));
  }
};

/** Stages each version in turn, recording every created path so a later failure still cleans up. */
const stageVersions = async (
  ctx: Context,
  top: string,
  staged: string[],
  versions: readonly [Uint8Array, Uint8Array, Uint8Array],
): Promise<[string, string, string]> => {
  const stage = async (bytes: Uint8Array): Promise<string> => {
    const path = await stageTempFile(ctx, `${top}/${TEMP_STEM}`, bytes);
    staged.push(path);
    return path.slice(top.length + 1);
  };
  const o = await stage(versions[0]);
  const a = await stage(versions[1]);
  const b = await stage(versions[2]);
  return [o, a, b];
};
