import { invalidPath } from '../../../domain/commands/error.js';
import { normalizePathCopy } from '../../../domain/path/normalize-path-copy.js';
import type { Context } from '../../../ports/context.js';
import type { RealpathFailureReason } from '../../primitives/internal/alternate-chain.js';
import { realPathOutcomeOf } from '../../primitives/internal/real-path.js';
import { requireWorkTree } from '../../primitives/internal/repo-state.js';

const SEPARATOR = '/';
/** git's `offset_1st_component` for a POSIX absolute path: the root `/`. */
const FIRST_COMPONENT_OFFSET = 1;

/** git's `normalize_path_copy` over an absolute path: the root kept, `undefined` where a `..` climbs above it. */
const normalizeAbsolute = (path: string): string | undefined => {
  // Stryker disable next-line MethodExpression: equivalent — normalizePathCopy drops the empty leading component, so '/a' and 'a' normalise alike.
  const rest = normalizePathCopy(path.slice(FIRST_COMPONENT_OFFSET));
  return rest === undefined ? undefined : `${SEPARATOR}${rest}`;
};

/** What follows a work tree spelt verbatim at the head of `path`, when it ends at a component boundary. */
const textuallyBelow = (path: string, workTree: string): string | undefined => {
  if (!path.startsWith(workTree)) return undefined;
  const next = path[workTree.length];
  if (next === SEPARATOR) return path.slice(workTree.length + 1);
  if (next === undefined || workTree.endsWith(SEPARATOR)) return path.slice(workTree.length);
  return undefined;
};

/** The walk faults git's `die_on_error` dies on; a permission refusal (an adapter's sandbox boundary too) reads as no match. */
const FATAL_REALPATH_FAULTS: ReadonlySet<RealpathFailureReason> = new Set([
  'FILE_NOT_FOUND',
  'NOT_A_DIRECTORY',
  'SYMLINK_LOOP',
]);

/** git resolves each candidate with `die_on_error`: a missing middle component refuses the pattern. */
const resolvesTo = async (ctx: Context, path: string, workTree: string): Promise<boolean> => {
  const outcome = await realPathOutcomeOf(ctx, path);
  if (outcome.kind === 'resolved') return outcome.path === workTree;
  if (FATAL_REALPATH_FAULTS.has(outcome.reason)) throw invalidPath(outcome.path);
  return false;
};

/**
 * git's scan for the work tree inside an absolute path: the first `/`-terminated prefix whose
 * real path is the work tree, then the whole path. Only the prefix is resolved; what follows it
 * stays as spelt.
 */
const physicallyBelow = async (
  ctx: Context,
  path: string,
  workTree: string,
): Promise<string | undefined> => {
  const start = path.startsWith(workTree) ? workTree.length : FIRST_COMPONENT_OFFSET;
  // Stryker disable next-line ArithmeticOperator: equivalent — the two extra positions hold the root `/` (prefix '' resolves ROOTLESS, no match) or no separator.
  for (let index = start + 1; index < path.length; index++) {
    if (path[index] !== SEPARATOR) continue;
    if (await resolvesTo(ctx, path.slice(0, index), workTree)) return path.slice(index + 1);
  }
  return (await resolvesTo(ctx, path, workTree)) ? '' : undefined;
};

/**
 * git's `prefix_path` over an absolute path: the path below the work tree it names (`''` for the
 * work tree itself), or `undefined` when it lies outside, as git dies `is outside repository`.
 */
export const workTreeRelativePath = async (
  ctx: Context,
  absolute: string,
): Promise<string | undefined> => {
  const normalized = normalizeAbsolute(absolute);
  if (normalized === undefined) return undefined;
  // Stryker disable next-line StringLiteral: equivalent — every caller holds a work tree: the root passed requireWorkTree and each nested owner is a checked-out submodule.
  const workTree = requireWorkTree(ctx, 'submodule status');
  return textuallyBelow(normalized, workTree) ?? physicallyBelow(ctx, normalized, workTree);
};
