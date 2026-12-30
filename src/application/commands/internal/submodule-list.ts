import {
  type FilePath,
  type HashConfig,
  isOid,
  ObjectId,
  type RefName,
} from '../../../domain/objects/index.js';
import { validateRefName } from '../../../domain/refs/index.js';
import type { Context } from '../../../ports/context.js';
import { assertDiffConfigValid } from '../../primitives/internal/diff-config-gate.js';
import { probeGitlinkCheckout } from '../../primitives/internal/gitlink-head.js';
import {
  createLeadingPathScanner,
  type LeadingPathScanner,
} from '../../primitives/internal/symlinked-leading-path.js';
import { readIndex } from '../../primitives/read-index.js';
import type { SubmoduleEntry } from '../../primitives/types.js';
import { type OwnedSubmoduleEntry, walkOwnedSubmodules } from '../../primitives/walk-submodules.js';
import { assertOperationalRepository, requireWorkTree } from './repo-state.js';
import { readableCheckout, validateSubmodulePath } from './submodule-absorb.js';
import { isSubmoduleActive } from './submodule-active.js';
import { readSettledRows } from './submodule-rows.js';
import { selectGitlinks } from './submodule-selection.js';
import type { RepositoryCheckout } from './submodule-state.js';

export interface SubmoduleListOptions {
  /** Tree-ish to walk. Default: `'HEAD'`. */
  readonly ref?: string;
  /** Descend into nested submodules' own `.gitmodules`. Default: `false`. */
  readonly recursive?: boolean;
  /**
   * Cap on recursion depth. Default: `MAX_SUBMODULE_DEPTH`. Entries at exactly
   * this depth are yielded but not recursed into.
   */
  readonly maxDepth?: number;
}

export interface SubmoduleListResult {
  readonly entries: ReadonlyArray<SubmoduleEntry>;
}

const coerceRef = (ref: string, config: HashConfig): RefName | ObjectId =>
  isOid(ref, config) ? ObjectId.from(ref) : validateRefName(ref);

/** The entry's path within the repository whose tree records it. */
const ownerRelativePath = ({ path, parent }: SubmoduleEntry): FilePath =>
  parent === undefined ? path : (path.slice(parent.length + 1) as FilePath);

const isActiveEntry = ({ entry, owner }: OwnedSubmoduleEntry): Promise<boolean> =>
  isSubmoduleActive(owner, entry.name, ownerRelativePath(entry));

/** git's status goes into a submodule only once it is active and its `.git` leads to a repository. */
const isEntered = async (ctx: Context, owned: OwnedSubmoduleEntry): Promise<boolean> =>
  (await isActiveEntry(owned)) &&
  (await probeGitlinkCheckout(ctx, owned.entry.path)).kind === 'repository';

/** The gitlinks git's status goes through in a repository: with none, it reads no `.gitmodules`. */
const statusGitlinks = async (owner: Context): Promise<ReadonlySet<string>> => {
  // Stryker disable next-line StringLiteral: equivalent — the walk starts at a context `submoduleList` has asked for its work tree, and goes on to submodules opened at their path: no owner lacks one, so the label is never shown.
  const workDir = requireWorkTree(owner, 'submodule status');
  const index = await readIndex(owner);
  const gitlinks = selectGitlinks(index, undefined);
  await readSettledRows(owner, { workDir, entries: index.entries }, gitlinks);
  return new Set(gitlinks.map(({ path }) => path));
};

type RowsCheck = (owned: OwnedSubmoduleEntry) => Promise<void>;

/**
 * Refuse, once per repository, the `.gitmodules` git's status would read there. git goes into a
 * submodule from the index that holds it, so one that only the walked tree holds is not read.
 */
const createRowsCheck = (): RowsCheck => {
  const gitlinksOf = new Map<Context, ReadonlySet<string>>();
  const entered = new Set<string>();
  return async ({ entry, owner }) => {
    if (entry.parent !== undefined && !entered.has(entry.parent)) return;
    const gitlinks = gitlinksOf.get(owner) ?? (await statusGitlinks(owner));
    gitlinksOf.set(owner, gitlinks);
    if (gitlinks.has(ownerRelativePath(entry))) entered.add(entry.path);
  };
};

/** What is checked out at the entry. git refuses a link along a submodule's path, a `.gitmodules` it cannot take, and a `.git` file it cannot follow. */
const assertListable = async (
  ctx: Context,
  scanner: LeadingPathScanner,
  checkRows: RowsCheck,
  owned: OwnedSubmoduleEntry,
): Promise<RepositoryCheckout | undefined> => {
  const { path } = owned.entry;
  await validateSubmodulePath(ctx, scanner, path);
  await checkRows(owned);
  return readableCheckout(ctx, path);
};

/**
 * Drain the walk in order. git checks each entry's path and `.git`, and runs the repository's
 * diff config pass at each active checked-out submodule, before reaching the next entry.
 */
const collectCheckingDiffConfig = async (
  ctx: Context,
  walk: AsyncIterable<OwnedSubmoduleEntry>,
): Promise<SubmoduleEntry[]> => {
  const scanner = createLeadingPathScanner(ctx);
  const checkRows = createRowsCheck();
  const entries: SubmoduleEntry[] = [];
  for await (const owned of walk) {
    const checkout = await assertListable(ctx, scanner, checkRows, owned);
    const active = await isActiveEntry(owned);
    if (active && checkout !== undefined) await assertDiffConfigValid(owned.owner, 'basic');
    entries.push(owned.entry);
  }
  return entries;
};

export const submoduleList = async (
  ctx: Context,
  opts: SubmoduleListOptions = {},
): Promise<SubmoduleListResult> => {
  await assertOperationalRepository(ctx);
  requireWorkTree(ctx, 'submodule status');
  const ref = coerceRef(opts.ref ?? 'HEAD', ctx.hashConfig);
  const recursive = opts.recursive === true;
  const walk = walkOwnedSubmodules(
    ctx,
    {
      ref,
      recursive,
      // Stryker disable next-line ConditionalExpression,ObjectLiteral: equivalent — `walkOwnedSubmodules` reads `options?.maxDepth ?? MAX_SUBMODULE_DEPTH`, so spreading `{ maxDepth: undefined }` is identical to spreading `{}`; the conditional only exists to keep the spread well-typed under `exactOptionalPropertyTypes`.
      ...(opts.maxDepth !== undefined ? { maxDepth: opts.maxDepth } : {}),
    },
    (owned) => isEntered(ctx, owned),
  );
  return { entries: await collectCheckingDiffConfig(ctx, walk) };
};
