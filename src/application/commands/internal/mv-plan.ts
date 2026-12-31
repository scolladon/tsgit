import {
  mvBadSource,
  mvDestinationBeyondSymlink,
  mvDestinationDirectoryMissing,
  mvDestinationExists,
  mvDestinationNotDirectory,
  mvIntoSelf,
  mvMultipleSourcesSameTarget,
  mvOverlappingSources,
  mvSourceConflicted,
  mvSourceDirectoryEmpty,
  mvSourceNotTracked,
} from '../../../domain/commands/error.js';
import { dirname, type TsgitError } from '../../../domain/error.js';
import type { IndexEntry } from '../../../domain/git-index/index.js';
import type { IndexPathKey } from '../../../domain/git-index/index-path-key.js';
import {
  escapedPathOf,
  hasBytePrefix,
  isLossy,
  keyOfPath,
  pathBytesOf,
  viewOfEscaped,
} from '../../../domain/git-index/index-path-key.js';
import { isStageZero, type StageZeroEntry } from '../../../domain/git-index/stage-zero-rewrite.js';
import { emptyPathspec } from '../../../domain/index.js';
import { encode, wellFormed } from '../../../domain/objects/encoding.js';
import type { FilePath } from '../../../domain/objects/object-id.js';
import { asciiLower } from '../../../domain/pretty/ascii.js';
import { validateWorkingTreePathOn } from '../../../domain/working-tree-path.js';
import type { Context } from '../../../ports/context.js';
import { readConfig } from '../../primitives/config-read.js';
import { joinPathSegment } from '../../primitives/internal/join-path-segment.js';
import { joinPath } from '../../primitives/internal/join-working-tree-path.js';
import {
  beyondSymlink,
  createLeadingPathScanner,
  type LeadingPathScanner,
} from '../../primitives/internal/symlinked-leading-path.js';
import type { MvOptions, MvSkipped, MvSkipReason } from '../mv.js';
import { requireWorkTree } from './repo-state.js';

type PlanSkipReason = Exclude<MvSkipReason, 'rename-failed'>;

type DestinationMode =
  | { readonly kind: 'rename'; readonly target: FilePath }
  | { readonly kind: 'into-dir'; readonly destDir: FilePath };

interface PlanItem {
  readonly kind: 'file' | 'directory';
  readonly source: FilePath;
  readonly target: FilePath;
  readonly entries: ReadonlyArray<StageZeroEntry>;
  /** Lossy and unmerged members left in place, which keep the source directory alive. */
  readonly retained: ReadonlyArray<IndexEntry>;
}

type Verdict =
  | {
      readonly kind: 'file' | 'directory';
      readonly entries: ReadonlyArray<StageZeroEntry>;
      readonly retained: ReadonlyArray<IndexEntry>;
      /** Members that stay put because their destination lies beyond a symbolic link. */
      readonly skippedMembers: ReadonlyArray<IndexEntry>;
    }
  | {
      readonly skip: PlanSkipReason;
      /** Names the refused member when it differs from the user's source. */
      readonly source?: FilePath;
      readonly target?: FilePath;
    };

interface MvRequest {
  readonly sources: ReadonlyArray<FilePath>;
  readonly firstSource: FilePath;
  readonly destination: string;
  readonly destNoSlash: FilePath;
}

type NamedSources = readonly [string, ...string[]];

export const namedSources = ([first, ...rest]: ReadonlyArray<string>): NamedSources => {
  if (first === undefined) throw emptyPathspec();
  return [first, ...rest];
};

const validatedEnd = (ctx: Context, end: string): FilePath =>
  validateWorkingTreePathOn(stripTrailingSlash(wellFormed(end)), ctx);

export const parseRequest = (
  ctx: Context,
  [first, ...rest]: NamedSources,
  destination: string,
): MvRequest => {
  const firstSource = validatedEnd(ctx, first);
  const validatedSources = [firstSource, ...rest.map((source) => validatedEnd(ctx, source))];
  assertNoOverlappingSources(validatedSources);
  const wellFormedDestination = wellFormed(destination);
  const destNoSlash = validatedEnd(ctx, wellFormedDestination);
  return {
    sources: validatedSources,
    firstSource,
    destination: wellFormedDestination,
    destNoSlash,
  };
};

export const planUnderLock = async (
  ctx: Context,
  index: MoveIndex,
  { sources, firstSource, destination, destNoSlash }: MvRequest,
  opts: MvOptions,
): Promise<Plan> => {
  const mode = await resolveDestinationMode(ctx, firstSource, destination, destNoSlash);
  if (mode.kind === 'rename' && sources.length > 1) {
    throw mvDestinationNotDirectory(firstSource, mode.target);
  }
  const policy = await destinationPolicyOf(ctx, opts);
  const plan = await buildPlan(ctx, index, sources, mode, opts, policy);
  assertNoTargetCollision(plan.planned);
  return plan;
};

/** What a move is planned against: the merged entries and the unmerged paths. */
interface MoveIndex {
  readonly byPath: ReadonlyMap<IndexPathKey, StageZeroEntry>;
  readonly unmerged: ReadonlyMap<IndexPathKey, IndexEntry>;
}

const resolveDestinationMode = async (
  ctx: Context,
  firstSource: FilePath,
  destination: string,
  destNoSlash: FilePath,
): Promise<DestinationMode> => {
  // A trailing slash makes git resolve a leading-and-final link (R17).
  const stat = destination.endsWith('/')
    ? await statOrUndefined(ctx, destNoSlash)
    : await lstatOrUndefined(ctx, destNoSlash);
  if (stat?.isDirectory === true) {
    return { kind: 'into-dir', destDir: destNoSlash };
  }
  if (destination.endsWith('/')) {
    // A trailing slash forces directory interpretation; the directory is absent.
    // `destination` (with its slash) is display-only here, never operated on.
    throw mvDestinationDirectoryMissing(firstSource, destination as FilePath);
  }
  return { kind: 'rename', target: destNoSlash };
};

interface Plan {
  readonly planned: ReadonlyArray<PlanItem>;
  readonly skipped: ReadonlyArray<MvSkipped>;
}

const buildPlan = async (
  ctx: Context,
  index: MoveIndex,
  sources: ReadonlyArray<FilePath>,
  mode: DestinationMode,
  opts: MvOptions,
  policy: DestinationPolicy,
): Promise<Plan> => {
  const planned: PlanItem[] = [];
  const skipped: MvSkipped[] = [];
  for (const source of sources) {
    const target = targetOf(mode, source);
    const verdict = await validateMove(ctx, index, source, target, opts, policy);
    if (!('skip' in verdict)) {
      skipped.push(...skippedMembersOf(verdict));
      const { kind, entries, retained } = verdict;
      planned.push({ kind, source, target, entries, retained });
    } else if (opts.skipErrors === true) {
      skipped.push({ source, reason: verdict.skip });
    } else {
      throw refusal(verdict.skip, verdict.source ?? source, verdict.target ?? target);
    }
  }
  return { planned, skipped };
};

// A tracked path is separated by `/` alone: a backslash is part of the name.
const leafName = (path: FilePath): string => path.slice(path.lastIndexOf('/') + 1);

const targetOf = (mode: DestinationMode, source: FilePath): FilePath =>
  mode.kind === 'rename'
    ? mode.target
    : (joinPathSegment(mode.destDir, leafName(source)) as FilePath);

const skippedMembersOf = ({
  skippedMembers,
}: {
  readonly skippedMembers: ReadonlyArray<IndexEntry>;
}): ReadonlyArray<MvSkipped> =>
  skippedMembers.map((member) => ({ source: member.path, reason: 'destination-beyond-symlink' }));

const validateMove = async (
  ctx: Context,
  index: MoveIndex,
  source: FilePath,
  target: FilePath,
  opts: MvOptions,
  policy: DestinationPolicy,
): Promise<Verdict> => {
  const classified = classifySource(index, source);
  if (classified.kind === 'untracked') return { skip: await untrackedVerdictOf(ctx, source) };
  if (!(await sourceExistsOnDisk(ctx, source, classified.kind))) return { skip: 'bad-source' };
  const unmovable = unmovableMembers(classified.entries, source, target, opts);
  if (unmovable !== undefined) return unmovable;
  if (target === source || target.startsWith(`${source}/`)) return { skip: 'into-self' };
  const conflicted = conflictedMember(classified, source, target, opts);
  if (conflicted !== undefined) return conflicted;
  const entries = classified.entries.filter(isMovable);
  const retained = classified.entries.filter((entry) => !isMovable(entry));
  const refused = await refuseDestination(ctx, index, {
    source,
    target,
    kind: classified.kind,
    policy,
    first: classified.entries[0],
    members: entries,
    retained,
    opts,
  });
  return refused ?? { kind: classified.kind, entries, retained, skippedMembers: [] };
};

const isMovable = (entry: IndexEntry): entry is StageZeroEntry =>
  isStageZero(entry) && !isLossy(entry);

// git refuses an unmerged source; for a directory it names the member, and `skipErrors`
// leaves the unmerged members behind instead.
const conflictedMember = (
  { kind, entries }: Exclude<SourceClass, { readonly kind: 'untracked' }>,
  source: FilePath,
  target: FilePath,
  opts: MvOptions,
): Verdict | undefined => {
  const member = entries.find((entry) => !isStageZero(entry));
  if (member === undefined) return undefined;
  if (kind === 'file') return { skip: 'conflicted' };
  if (opts.skipErrors === true) return undefined;
  return { skip: 'conflicted', source: member.path, target: repath(member, source, target) };
};

const unmovableMembers = (
  members: ReadonlyArray<IndexEntry>,
  source: FilePath,
  target: FilePath,
  opts: MvOptions,
): Verdict | undefined => {
  const lossyMember = members.find(isLossy);
  if (lossyMember !== undefined && opts.skipErrors !== true) {
    return memberBadSource(lossyMember, source, target);
  }
  return members.every(isLossy) ? { skip: 'bad-source' } : undefined;
};

interface DestinationCheck {
  readonly source: FilePath;
  readonly target: FilePath;
  readonly kind: 'file' | 'directory';
  readonly policy: DestinationPolicy;
  /** The first tracked member, which a refusal names; without `skipErrors` it is addressable. */
  readonly first: IndexEntry;
  /** The addressable members: what actually moves. */
  readonly members: ReadonlyArray<IndexEntry>;
  readonly retained: ReadonlyArray<IndexEntry>;
  readonly opts: MvOptions;
}

const refuseDestination = async (
  ctx: Context,
  index: MoveIndex,
  check: DestinationCheck,
): Promise<Verdict | undefined> => {
  const { source, target, kind, policy } = check;
  if (await destinationBeyondSymlink(ctx, policy.scanner, target)) {
    return beyondSymlinkVerdict(check);
  }
  // `dirname` of a validated path is a prefix of it — still a valid repo path.
  const parent = dirname(target) as FilePath;
  // Stryker disable next-line StringLiteral: equivalent — parent is never this literal, and when parent === '' the work-tree root makes isDirectoryOnDisk('') true, so any comparison literal takes the same no-throw path (the `!== ''` short-circuit only spares a redundant lstat)
  if (parent !== '' && !(await isDirectoryOnDisk(ctx, parent))) {
    throw mvDestinationDirectoryMissing(source, target);
  }
  if (await destinationFree(ctx, index, source, target, kind, policy)) return undefined;
  return { skip: 'destination-exists' };
};

// An existing destination is never this refusal: it reports as present or as a
// missing directory, whichever the plain checks decide.
const destinationBeyondSymlink = async (
  ctx: Context,
  scanner: LeadingPathScanner,
  target: FilePath,
): Promise<boolean> =>
  (await lstatOrUndefined(ctx, target)) === undefined && (await beyondSymlink(scanner, target));

// Git renames the directory itself through the link and skips each member it
// cannot place; a file has no such partial outcome.
const beyondSymlinkVerdict = ({
  kind,
  source,
  target,
  first,
  members,
  retained,
  opts,
}: DestinationCheck): Verdict => {
  const skip = 'destination-beyond-symlink';
  if (kind === 'file') return { skip };
  if (opts.skipErrors === true) {
    return { kind, entries: [], retained, skippedMembers: members };
  }
  return { skip, source: first.path, target: repath(first, source, target) };
};

// Git names the member it cannot address, in the view a message can carry.
const memberBadSource = (member: IndexEntry, source: FilePath, target: FilePath): Verdict => {
  const escaped = escapedPathOf(member);
  return {
    skip: 'bad-source',
    source: viewOfEscaped(escaped),
    target: viewOfEscaped(`${target}${escaped.slice(source.length)}` as FilePath),
  };
};

type TrackedEntries = readonly [IndexEntry, ...IndexEntry[]];

type SourceClass =
  | { readonly kind: 'file'; readonly entries: TrackedEntries }
  | { readonly kind: 'directory'; readonly entries: TrackedEntries }
  | { readonly kind: 'untracked' };

export const classifySource = ({ byPath, unmerged }: MoveIndex, source: FilePath): SourceClass => {
  const key = keyOfPath(source);
  const exact = byPath.get(key) ?? unmerged.get(key);
  if (exact !== undefined) return { kind: 'file', entries: [exact] };
  const prefix = encode(source);
  const entries = [...byPath.values(), ...unmerged.values()].filter((entry) =>
    hasBytePrefix(pathBytesOf(entry), prefix),
  );
  const [first, ...rest] = entries;
  if (first === undefined) return { kind: 'untracked' };
  return { kind: 'directory', entries: [first, ...rest] };
};

const sourceExistsOnDisk = async (
  ctx: Context,
  source: FilePath,
  kind: 'file' | 'directory',
): Promise<boolean> => {
  const stat = await lstatOrUndefined(ctx, source);
  if (stat === undefined) return false;
  if (kind === 'directory') return stat.isDirectory && !stat.isSymbolicLink;
  return stat.isFile || stat.isSymbolicLink;
};

// git's `lstat` of the source fails before it consults the index, so an absent path is a bad source.
// A plain directory without a tracked member is "empty" to git; a link or a file is just untracked.
const untrackedVerdictOf = async (ctx: Context, source: FilePath): Promise<PlanSkipReason> => {
  const stat = await lstatOrUndefined(ctx, source);
  if (stat === undefined) return 'bad-source';
  return stat.isDirectory ? 'source-directory-empty' : 'source-not-tracked';
};

interface DestinationPolicy {
  readonly force: boolean;
  readonly ignoreCase: boolean;
  readonly scanner: LeadingPathScanner;
}

// Read once per call: the config does not change under the index lock.
const destinationPolicyOf = async (ctx: Context, opts: MvOptions): Promise<DestinationPolicy> => ({
  force: opts.force === true,
  ignoreCase: (await readConfig(ctx)).core?.ignoreCase === true,
  scanner: createLeadingPathScanner(ctx),
});

const destinationFree = async (
  ctx: Context,
  { byPath, unmerged }: MoveIndex,
  source: FilePath,
  target: FilePath,
  kind: 'file' | 'directory',
  policy: DestinationPolicy,
): Promise<boolean> => {
  // Git's escape: a file whose target is its own case variant is the same path on a
  // case-insensitive store. A directory source has no such escape.
  const caseVariantOfFile =
    kind === 'file' && policy.ignoreCase && asciiLower(source) === asciiLower(target);
  const onDisk = !caseVariantOfFile && (await lstatOrUndefined(ctx, target)) !== undefined;
  const tracked = byPath.has(keyOfPath(target)) || unmerged.has(keyOfPath(target));
  if (!tracked && !onDisk) return true;
  // `force` overwrites only a file source; a directory source over an existing
  // path is always refused (verified against git: `mv -f dir present-file` fails).
  return kind === 'file' && policy.force;
};

// Refuse moving both a directory and something inside it (`mv a a/b dir`) — the
// shared subtree would be relocated twice. Faithful to git's
// "cannot move both 'a/b' and its parent directory 'a'".
const assertNoOverlappingSources = (sources: ReadonlyArray<FilePath>): void => {
  for (const parent of sources) {
    for (const child of sources) {
      // equivalent-mutant: a path never startsWith(itself + '/'), so the self-pair is
      // already excluded by the startsWith check; the `child !== parent` operand is
      // redundant and forcing it true cannot change the outcome.
      if (child !== parent && child.startsWith(`${parent}/`)) {
        throw mvOverlappingSources(child, parent);
      }
    }
  }
};

const assertNoTargetCollision = (planned: ReadonlyArray<PlanItem>): void => {
  const seen = new Set<FilePath>();
  for (const item of planned) {
    if (seen.has(item.target)) throw mvMultipleSourcesSameTarget(item.source, item.target);
    seen.add(item.target);
  }
};

// `entry.path` is `source` (file) or `${source}/…` (directory member), so the
// suffix after `source` (possibly empty) reparents onto `target` unchanged.
export const repath = (entry: IndexEntry, source: FilePath, target: FilePath): FilePath =>
  `${target}${entry.path.slice(source.length)}` as FilePath;

const refusal = (reason: PlanSkipReason, source: FilePath, target: FilePath): TsgitError => {
  switch (reason) {
    case 'conflicted':
      return mvSourceConflicted(source, target);
    case 'source-not-tracked':
      return mvSourceNotTracked(source, target);
    case 'source-directory-empty':
      return mvSourceDirectoryEmpty(source, target);
    case 'bad-source':
      return mvBadSource(source, target);
    case 'destination-exists':
      return mvDestinationExists(source, target);
    case 'into-self':
      return mvIntoSelf(source, target);
    case 'destination-beyond-symlink':
      return mvDestinationBeyondSymlink(source, target);
  }
};

const stripTrailingSlash = (path: string): string =>
  path.endsWith('/') ? path.slice(0, -1) : path;

const workPath = (ctx: Context, path: FilePath): string =>
  joinPath(requireWorkTree(ctx, 'mv'), path);

export const lstatOrUndefined = async (
  ctx: Context,
  path: FilePath,
): Promise<Awaited<ReturnType<Context['fs']['lstat']>> | undefined> =>
  ctx.fs.lstat(workPath(ctx, path)).catch(() => undefined);

const statOrUndefined = async (
  ctx: Context,
  path: FilePath,
): Promise<Awaited<ReturnType<Context['fs']['stat']>> | undefined> =>
  ctx.fs.stat(workPath(ctx, path)).catch(() => undefined);

const isDirectoryOnDisk = async (ctx: Context, path: FilePath): Promise<boolean> => {
  // `stat` follows the parent's own link, as `rename(2)` does.
  return (await statOrUndefined(ctx, path))?.isDirectory === true;
};

export type { MoveIndex, Plan, PlanItem };
