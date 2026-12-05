import { hookFailed } from '../../domain/commands/error.js';
import type { HookName } from '../../domain/hooks/index.js';
import type { Context, RepositoryLayout } from '../../ports/context.js';
import type { HookRequest, HookResult } from '../../ports/hook-runner.js';
import { readConfig } from './config-read.js';
import { isAbsolutePath } from './internal/absolute-path.js';
import { expandHomePrefix, HOME_PREFIX } from './internal/expand-home-path.js';
import { joinPath } from './internal/join-working-tree-path.js';
import { assertNoValuelessConfig } from './internal/valueless-config-guard.js';
import { commonDirOf, getSpawnCwd } from './path-layout.js';

const HOOKS_SUBDIR = 'hooks';

/**
 * Sentinel subdirectory an empty (`''`) `core.hooksPath` resolves to. git never
 * creates it, so every `${dir}/<hook>` lookup misses and no hook ever fires —
 * git's "empty hooksPath ⇒ feature-off" without re-enabling the default-dir
 * hook (absent) or a worktree-root one (CWD).
 */
export const NO_HOOKS_SUBDIR = '.tsgit-no-hooks';

/**
 * Resolve the directory hook scripts live in: `core.hooksPath` when set, else
 * `${gitDir}/hooks`. An absolute `hooksPath` is used verbatim; a `~/`-prefixed
 * one expands against `layout.homeDir` (falling back to the default when no
 * home is known); a relative one resolves against the working-tree root. An
 * empty `hooksPath` is feature-off — distinct from absent (which fires the
 * default dir) — so it resolves to a reserved no-hooks sentinel directory.
 */
export const resolveHooksDir = (
  hooksPath: string | undefined,
  layout: RepositoryLayout,
): string => {
  const fallback = `${commonDirOf(layout)}/${HOOKS_SUBDIR}`;
  if (hooksPath === undefined) return fallback;
  if (hooksPath === '') return `${commonDirOf(layout)}/${NO_HOOKS_SUBDIR}`;
  if (hooksPath.startsWith(HOME_PREFIX)) {
    return expandHomePrefix(hooksPath, layout.homeDir) ?? fallback;
  }
  if (isAbsolutePath(hooksPath)) return hooksPath;
  // A relative hooksPath resolves against the working-tree root when there
  // is one; a bare repo (git's own bare hooks run with PWD=<bare.git>) has
  // none, so gitDir is the faithful fallback.
  return joinPath(layout.workDir ?? layout.gitDir, hooksPath);
};

/** Optional arguments and stdin a caller threads into a hook invocation. */
export interface HookInput {
  readonly args?: ReadonlyArray<string>;
  readonly stdin?: string;
}

/**
 * The hooks directory for this context. Refuses a present-but-valueless
 * `core.hooksPath` (mirroring git's `find_hook` death) before any hook file is
 * looked up.
 */
const hooksDirOf = async (ctx: Context): Promise<string> => {
  await assertNoValuelessConfig(ctx, 'core', undefined, ['hookspath']);
  const config = await readConfig(ctx);
  return resolveHooksDir(config.core?.hooksPath, ctx.layout);
};

/**
 * git's `find_hook`: whether the hook would run. No runner ⇒ false; a runner
 * without `find` is treated as having every hook.
 */
export const hookExists = async (ctx: Context, name: HookName): Promise<boolean> => {
  const runner = ctx.hooks;
  if (runner === undefined) return false;
  if (runner.find === undefined) return true;
  return runner.find({ name, hooksDir: await hooksDirOf(ctx) });
};

/**
 * Resolve `ctx.hooks`, fill the `HookRequest` from `ctx.layout` + config, and
 * invoke the runner. Returns `undefined` when no runner is wired (browser, or
 * opted out); otherwise the raw `HookResult`. The shared chokepoint both the
 * blocking (`runHook`) and informational (`runInformationalHook`) entry points
 * layer exit-code policy on top of. Refuses a present-but-valueless
 * `core.hooksPath` at the point the hooks dir is resolved (mirroring git's
 * `find_hook` death), before any hook file is looked up.
 */
const invokeHook = async (
  ctx: Context,
  name: HookName,
  input: HookInput,
): Promise<HookResult | undefined> => {
  const runner = ctx.hooks;
  if (runner === undefined) return undefined;
  const request: HookRequest = {
    name,
    hooksDir: await hooksDirOf(ctx),
    workDir: getSpawnCwd(ctx.layout),
    gitDir: ctx.layout.gitDir,
    args: input.args ?? [],
    stdin: input.stdin ?? '',
    ...(ctx.signal !== undefined ? { signal: ctx.signal } : {}),
  };
  return runner.run(request);
};

/** Whether a hook file actually ran (git's `invoked_hook`). */
export type HookOutcome = 'ran' | 'skipped';

/**
 * Run a blocking git hook through `ctx.hooks`, reporting whether a hook file
 * ran. `skipped` when no `HookRunner` is wired (browser, or opted out) or the
 * hook file is absent / not executable; `ran` on exit 0. Throws `HOOK_FAILED`
 * on a non-zero exit — the caller's signal to abort the operation.
 */
export const runBlockingHook = async (
  ctx: Context,
  name: HookName,
  input: HookInput = {},
): Promise<HookOutcome> => {
  const result = await invokeHook(ctx, name, input);
  if (result === undefined || result.kind === 'skipped') return 'skipped';
  if (result.exitCode !== 0) {
    throw hookFailed(name, result.exitCode, result.stderr);
  }
  return 'ran';
};

/** As `runBlockingHook`, for callers that do not care whether the hook ran. */
export const runHook = async (
  ctx: Context,
  name: HookName,
  input: HookInput = {},
): Promise<void> => {
  await runBlockingHook(ctx, name, input);
};

/**
 * Run an informational (`post-*`) git hook — fire-and-forget. The operation has
 * already completed, so git ignores a post-hook's exit code (it cannot abort);
 * tsgit does the same: absent runner, `skipped`, or any exit code → no throw,
 * no return value. The runner never rejects, so this only ever resolves.
 */
export const runInformationalHook = async (
  ctx: Context,
  name: HookName,
  input: HookInput = {},
): Promise<void> => {
  await invokeHook(ctx, name, input);
};
