import { unsupportedOperation } from '../../../domain/error.js';
import { NO_PARSER_OFFSET } from '../../../domain/git-index/path-validator.js';
import {
  decodeEscapingInvalid,
  encodeEscaped,
  wellFormed,
} from '../../../domain/objects/encoding.js';
import { FILE_MODE, type FilePath } from '../../../domain/objects/index.js';
import type { Context, RepositoryLayout } from '../../../ports/context.js';
import type { FileSystem } from '../../../ports/file-system.js';
import { deriveContext } from '../derive-context.js';
import { lstatIfReachable } from './fs-probes.js';
import { indexPathRulesOf } from './index-path-rules.js';
import { joinPath } from './join-working-tree-path.js';
import { inheritedAcceptanceVerdicts } from './layout-verdict.js';
import { requireWorkTree } from './repo-state.js';

const isSpellingOfItsBytes = (name: string): boolean =>
  decodeEscapingInvalid(encodeEscaped(name)) === name;

/** A second spelling of the same bytes has no path anywhere: it would be the directory of another name. */
const hasModulePath = (ctx: Context, name: string): boolean =>
  wellFormed(name) === name || (ctx.fs.holdsRawBytes === true && isSpellingOfItsBytes(name));

/**
 * The absorbed git directory of the submodule called `name`. A raw byte of the name is an
 * escape in a port path, and a file system that cannot hold that byte would write U+FFFD:
 * the directory of another submodule. Such a name is refused rather than lead there; the
 * refusal does not echo it.
 */
export const moduleGitDir = (ctx: Context, name: string): string => {
  if (!hasModulePath(ctx, name)) {
    throw unsupportedOperation(
      'reach the git directory of a submodule',
      'the submodule name holds a byte that is not UTF-8',
    );
  }
  return `${ctx.layout.gitDir}/modules/${name}`;
};

/** Whether something is checked out at a gitlink: its `.git`, a file or a directory. */
const isCheckedOut = (ctx: Context, treeRelPath: FilePath): Promise<boolean> =>
  ctx.fs.exists(`${joinPath(requireWorkTree(ctx, 'deriveSubmoduleContext'), treeRelPath)}/.git`);

/**
 * Build a child `Context` whose object store is a submodule's absorbed gitdir
 * (`${gitDir}/modules/<name>`, working tree at `${workDir}/<treeRelPath>`). The
 * frozen-layout core shared by the read-side derivation (which gates on HEAD
 * existence) and the clone-target derivation (which does not, the gitdir being
 * about to be created).
 *
 * `promisor` and `hooks` are dropped — both close over the parent `Context` and
 * would fire against the parent's gitdir if invoked while operating on the child.
 *
 * A submodule is a genuinely DIFFERENT repository — its common dir is its own
 * absorbed gitdir, not the parent's — so `deriveContext` mints a fresh
 * session and every identity-keyed cache starts cold, unlike the worktree
 * derivation above.
 */
const buildChildContext = (ctx: Context, name: string, treeRelPath: FilePath): Context =>
  deriveGitlinkContext(ctx, moduleGitDir(ctx, name), treeRelPath);

/** What a gitlink's repository needs beyond the parent's own: the filesystem that reaches it. */
interface GitlinkReach {
  readonly fs?: FileSystem;
  /** Where the repository keeps shared refs and config when that is not its `gitDir` (a linked worktree's admin dir). */
  readonly commonDir?: string;
  /** The ref backend the repository declares; a submodule command assumes `files`. */
  readonly refStorage?: RepositoryLayout['refStorage'];
}

/**
 * Derive a child `Context` for the repository a gitlink's checkout leads to:
 * working tree at `${workDir}/<treeRelPath>`, object store at `gitDir`, wherever
 * that is. The caller vouches for `gitDir`; nothing is probed here. A `gitDir`
 * outside the parent's containment roots is reached through `reach.fs`.
 */
export const deriveGitlinkContext = (
  ctx: Context,
  gitDir: string,
  treeRelPath: FilePath,
  reach: GitlinkReach = {},
): Context => {
  const workDir = joinPath(requireWorkTree(ctx, 'deriveSubmoduleContext'), treeRelPath);
  const { promisor: _promisor, hooks: _hooks, ...rest } = ctx;
  return deriveContext(rest, {
    ...(reach.fs !== undefined ? { fs: reach.fs } : {}),
    layout: Object.freeze({
      workDir,
      gitDir,
      ...(reach.commonDir !== undefined && reach.commonDir !== gitDir
        ? { commonDir: reach.commonDir }
        : {}),
      bare: false,
      // A submodule is its own repository and can declare its own
      // `extensions.refStorage`, independent of the parent's — this
      // derivation does not run the Stage-2 scan, so it defaults to
      // 'files' by explicit assignment rather than copying the parent's
      // value (unlike the worktree derivation, which shares one repository).
      // A caller that has read the child's config passes what it declares.
      refStorage: reach.refStorage ?? 'files',
      // Stryker disable next-line ConditionalExpression,BooleanLiteral,EqualityOperator,ObjectLiteral: equivalent — when `homeDir` is undefined the always-true mutant yields `{ homeDir: undefined }`, indistinguishable from the `{}` branch on `layout.homeDir`; the conditional only exists to satisfy `exactOptionalPropertyTypes`. The killable always-`{}` half is covered by the homeDir-propagation tests.
      ...(ctx.layout.homeDir !== undefined ? { homeDir: ctx.layout.homeDir } : {}),
      ...inheritedAcceptanceVerdicts(ctx.layout),
    }),
    cwd: workDir,
  });
};

/**
 * Whether the submodule can have a git directory: a hostile path refuses, and so does a
 * checked-out one whose name has no path.
 *
 * `treeRelPath` is a gitlink entry's own name, straight off a tree walk. The object-parse
 * layer no longer refuses a `..` or separator-bearing name — git refuses those where a path
 * is materialised, not where a tree is read — and this path becomes the child repository's
 * work directory. Checked here rather than where the context is built, so a hostile name is
 * refused whether or not the submodule happens to be initialised locally.
 */
export const reachesModule = async (
  ctx: Context,
  name: string,
  treeRelPath: FilePath,
): Promise<boolean> => {
  indexPathRulesOf(ctx).validateIndexPath(treeRelPath, NO_PARSER_OFFSET, FILE_MODE.GITLINK);
  if (!hasModulePath(ctx, name) && !(await isCheckedOut(ctx, treeRelPath))) return false;
  moduleGitDir(ctx, name);
  return true;
};

/**
 * Derive a child `Context` for an **already-cloned** submodule, or `undefined`
 * when it is not locally available (no `name`, the gitdir's `HEAD` is absent —
 * uninitialised — or its gitdir is already `visited`, i.e. a recursion cycle).
 * Shared by the read-side recursive walk and the write-side `deinit`/`sync`
 * checks. A checked-out submodule whose name has no path is refused: answering
 * `undefined` would tell `deinit` there is nothing to lose.
 *
 * `name` is the `.gitmodules` subsection name, already rejected by
 * `parseGitmodules` if unsafe. That covers `name`, which builds the child's
 * gitdir — it says nothing about `treeRelPath`, which builds the child's work
 * directory and arrives unvalidated from a tree walk; `buildChildContext`
 * checks that one itself.
 */
export const deriveSubmoduleContext = async (
  ctx: Context,
  name: string | undefined,
  treeRelPath: FilePath,
  visited: ReadonlySet<string> = new Set(),
): Promise<Context | undefined> => {
  // Stryker disable next-line ConditionalExpression: equivalent — letting an `undefined` name through builds `gitDir = '…/modules/undefined'`, which fails the next `fs.exists` probe and still returns `undefined`; identical observable behaviour.
  if (name === undefined) return undefined;
  if (!(await reachesModule(ctx, name, treeRelPath))) return undefined;
  const gitDir = moduleGitDir(ctx, name);
  // Defense-in-depth: under the absorbed layout + safe-name rules, the child
  // gitDir strictly extends an ancestor (`/modules/<name>` is appended at every
  // step), so it can never equal a visited entry — the guard is intentionally
  // present to catch future contract changes (e.g. a relaxed name rule).
  // Stryker disable next-line ConditionalExpression,BooleanLiteral: equivalent — visited.has(gitDir) is always false under the current contract, so replacing it with `false` produces identical behaviour; the guard's value is defensive, not behavioral.
  if (visited.has(gitDir)) return undefined;
  // Verdict: discovery-tier — a presence probe (uninitialised-submodule
  // detection), not a content read; a reftable repository's HEAD file still
  // exists as the routing stub. A module that leads beneath a file has none.
  // Stryker disable next-line ConditionalExpression: equivalent — when the HEAD probe is false (uninitialised), removing the early `return undefined` lets the child Context be returned; downstream reads then surface the resulting `OBJECT_NOT_FOUND` and yield the same "no children" outcome.
  if ((await lstatIfReachable(ctx.fs, `${gitDir}/HEAD`)) === undefined) return undefined;
  return buildChildContext(ctx, name, treeRelPath);
};

/**
 * Derive a child `Context` targeting the absorbed gitdir a submodule is **about
 * to be cloned into** — the clone/checkout substrate for `add`/`update`. Unlike
 * `deriveSubmoduleContext` it does not probe for an existing `HEAD` (the gitdir
 * does not exist yet) and always returns a Context. The SSRF-wrapped `transport`
 * and `config` are inherited so the child clone is guarded identically to a
 * top-level clone.
 */
export const deriveSubmoduleCloneContext = (
  ctx: Context,
  name: string,
  treeRelPath: FilePath,
): Context => buildChildContext(ctx, name, treeRelPath);
