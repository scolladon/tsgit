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
import { dirname, TsgitError } from '../../../domain/error.js';
import type { GitIndex, IndexEntry } from '../../../domain/git-index/index.js';
import {
  hasBytePrefix,
  type IndexPathKey,
  isLossy,
  keyOfPath,
  pathBytesOf,
} from '../../../domain/git-index/index-path-key.js';
import { isStageZero, type StageZeroEntry } from '../../../domain/git-index/stage-zero-rewrite.js';
import { emptyPathspec } from '../../../domain/index.js';
import { compareBytes, encode, wellFormed } from '../../../domain/objects/encoding.js';
import { FILE_MODE } from '../../../domain/objects/index.js';
import type { FilePath } from '../../../domain/objects/object-id.js';
import { asciiLower } from '../../../domain/pretty/ascii.js';
import { validateWorkingTreePathOn } from '../../../domain/working-tree-path.js';
import type { Context } from '../../../ports/context.js';
import { readConfig } from '../../primitives/config-read.js';
import { joinPathSegment } from '../../primitives/internal/join-path-segment.js';
import { joinPath } from '../../primitives/internal/join-working-tree-path.js';
import { lazily } from '../../primitives/internal/lazily.js';
import {
  beyondSymlink,
  createLeadingPathScanner,
  type LeadingPathScanner,
} from '../../primitives/internal/symlinked-leading-path.js';
import type { MvOptions, MvSkipped, MvSkipReason } from '../mv.js';
import { assertGitmodulesStaged } from './gitmodules-file.js';
import { requireWorkTree } from './repo-state.js';
import { connectedRepository, type GitlinkMove } from './submodule-move.js';

type PlanSkipReason = Exclude<MvSkipReason, 'rename-failed'>;

type DestinationMode =
  | { readonly kind: 'rename'; readonly target: FilePath }
  | { readonly kind: 'into-dir'; readonly destDir: FilePath };

interface PlannedMove {
  readonly source: FilePath;
  readonly target: FilePath;
  readonly entries: ReadonlyArray<StageZeroEntry>;
  /** The gitlinks with a directory on disk that the move takes along, in index order. */
  readonly gitlinks: ReadonlyArray<GitlinkMove>;
}

interface PlannedEntry extends PlannedMove {
  readonly kind: 'file' | 'submodule';
}

interface PlannedDirectory extends PlannedMove {
  readonly kind: 'directory';
  /** Lossy and unmerged members left in place, which keep the source directory alive. */
  readonly retained: ReadonlyArray<IndexEntry>;
}

type PlanItem = PlannedEntry | PlannedDirectory;

/** A named source the index tracks and the disk matches. */
type TrackedNamed =
  | {
      readonly kind: 'file' | 'submodule';
      readonly source: FilePath;
      readonly target: FilePath;
      readonly entry: StageZeroEntry;
    }
  | {
      readonly kind: 'directory';
      readonly source: FilePath;
      readonly target: FilePath;
      readonly members: ReadonlyArray<IndexEntry>;
    };

type DirectorySource = Extract<TrackedNamed, { readonly kind: 'directory' }>;

/** A named source that passed its own checks; its members are not looked at yet. */
type NamedSource =
  | DirectorySource
  | (Exclude<TrackedNamed, DirectorySource> & {
      readonly gitlinks: ReadonlyArray<GitlinkMove>;
    });

interface RefusedSource {
  readonly skip: PlanSkipReason;
  readonly source: FilePath;
  readonly target: FilePath;
}

/** What one named source comes to: the move it plans, if any, and what it leaves behind. */
interface SourceOutcome {
  readonly item?: PlanItem;
  readonly skipped: ReadonlyArray<MvSkipped>;
}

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
    throw mvDestinationNotDirectory(firstSource, destination as FilePath);
  }
  const policy = await planPolicyOf(ctx, index, opts);
  return buildPlan(ctx, index, sources, mode, opts, policy);
};

/**
 * What a move is planned against: the entries as read, the merged ones by path, one of each
 * unmerged path, the unmerged paths a gitlink is a stage of, and the mtime of the index, the racy
 * test's reference.
 */
interface MoveIndex {
  readonly read: ReadonlyArray<IndexEntry>;
  readonly indexMtime: GitIndex['indexMtime'];
  readonly byPath: ReadonlyMap<IndexPathKey, StageZeroEntry>;
  readonly unmerged: ReadonlyMap<IndexPathKey, IndexEntry>;
  readonly unmergedGitlinks: ReadonlySet<IndexPathKey>;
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
  const keepsSlash =
    // Stryker disable next-line StringLiteral: equivalent — without a final slash `destination` is `destNoSlash`, so both branches below answer the same path.
    destination.endsWith('/') && !(await statOrUndefined(ctx, firstSource))?.isDirectory;
  // Only a directory can take a new name written with a slash. For anything else git keeps
  // the slash, so every refusal shows it and the file check refuses it.
  return { kind: 'rename', target: keepsSlash ? (destination as FilePath) : destNoSlash };
};

interface Plan {
  readonly planned: ReadonlyArray<PlanItem>;
  readonly skipped: ReadonlyArray<MvSkipped>;
}

// git checks every named source before it looks at a member of any directory.
const buildPlan = async (
  ctx: Context,
  index: MoveIndex,
  sources: ReadonlyArray<FilePath>,
  mode: DestinationMode,
  opts: MvOptions,
  policy: PlanPolicy,
): Promise<Plan> => {
  const checked: Array<NamedSource | RefusedSource> = [];
  for (const source of sources) {
    const target = targetOf(mode, source);
    const verdict = await checkNamedSource(ctx, index, source, target, opts, policy);
    checked.push(reportRefusedSource(verdict, opts));
  }
  const outcomes: SourceOutcome[] = [];
  for (const verdict of checked) outcomes.push(await settleSource(ctx, verdict, opts, policy));
  return {
    planned: outcomes.flatMap(({ item }) => (item === undefined ? [] : [item])),
    skipped: outcomes.flatMap(({ skipped }) => skipped),
  };
};

const reportRefusedSource = (
  verdict: NamedSource | RefusedSource,
  opts: MvOptions,
): NamedSource | RefusedSource => {
  if ('skip' in verdict && opts.skipErrors !== true) {
    throw refusal(verdict.skip, verdict.source, verdict.target);
  }
  return verdict;
};

const settleSource = async (
  ctx: Context,
  checked: NamedSource | RefusedSource,
  opts: MvOptions,
  policy: PlanPolicy,
): Promise<SourceOutcome> => {
  if ('skip' in checked) {
    return { skipped: [{ source: checked.source, reason: checked.skip }] };
  }
  if (checked.kind === 'directory') return planMembers(ctx, checked, opts, policy);
  const { kind, source, target, entry, gitlinks } = checked;
  return { item: { kind, source, target, entries: [entry], gitlinks }, skipped: [] };
};

// git dies on either of these, whatever `skipErrors` says. An unmerged gitlink, which it can skip,
// is refused before.
const checkedGitlinkMove = async (
  ctx: Context,
  policy: PlanPolicy,
  from: FilePath,
  to: FilePath,
): Promise<GitlinkMove> => {
  await policy.assertStaged();
  return { from, to, repository: await connectedRepository(ctx, from) };
};

// A tracked path is separated by `/` alone: a backslash is part of the name.
const leafName = (path: FilePath): string => path.slice(path.lastIndexOf('/') + 1);

const targetOf = (mode: DestinationMode, source: FilePath): FilePath =>
  mode.kind === 'rename'
    ? mode.target
    : (joinPathSegment(mode.destDir, leafName(source)) as FilePath);

const checkNamedSource = async (
  ctx: Context,
  index: MoveIndex,
  source: FilePath,
  target: FilePath,
  opts: MvOptions,
  policy: PlanPolicy,
): Promise<NamedSource | RefusedSource> => {
  const refused = (skip: PlanSkipReason): RefusedSource => ({ skip, source, target });
  // git's `lstat` of the source fails before it consults the index.
  const stat = await lstatOrUndefined(ctx, source);
  if (stat === undefined) return refused('bad-source');
  const misplaced = await misplacedReason(ctx, stat, source, target);
  if (misplaced !== undefined) return refused(misplaced);
  const named = checkTrackedSource(index, stat, source, target, opts);
  if ('skip' in named) return named;
  if (target.endsWith('/')) return refused('destination-directory-missing');
  return checkByKind(ctx, named, policy);
};

const misplacedReason = async (
  ctx: Context,
  { isDirectory }: DiskStat,
  source: FilePath,
  target: FilePath,
): Promise<PlanSkipReason | undefined> => {
  if (target === source || target.startsWith(`${source}/`)) return 'into-self';
  if (!isDirectory || (await lstatOrUndefined(ctx, target)) === undefined) return undefined;
  return 'destination-exists';
};

// git tests the destination of files only; a taken one was refused above for a directory.
const checkByKind = async (
  ctx: Context,
  named: TrackedNamed,
  policy: PlanPolicy,
): Promise<NamedSource | RefusedSource> => {
  if (named.kind === 'directory') return named;
  const { kind, source, target } = named;
  if (kind === 'submodule') {
    return { ...named, gitlinks: [await checkedGitlinkMove(ctx, policy, source, target)] };
  }
  const refused = await refuseFileDestination(ctx, { source, target, policy });
  return refused ?? { ...named, gitlinks: [] };
};

const checkTrackedSource = (
  index: MoveIndex,
  stat: DiskStat,
  source: FilePath,
  target: FilePath,
  opts: MvOptions,
): TrackedNamed | RefusedSource => {
  const refused = (skip: PlanSkipReason): RefusedSource => ({ skip, source, target });
  const classified = classifySource(index, source);
  // A plain directory without a tracked member is "empty" to git; a link or a file is just untracked.
  if (classified.kind === 'untracked') {
    return refused(stat.isDirectory ? 'source-directory-empty' : 'source-not-tracked');
  }
  if (isDirectoryAtFile(stat, classified)) throw mvBadSource(source, target);
  if (isUnmergedGitlink(index, source)) return refused('conflicted');
  const submodule = submoduleSourceOf(stat, classified, source, target);
  if (submodule !== undefined) return submodule;
  if (!matchesKind(stat, classified.kind)) return refused('bad-source');
  if (opts.skipErrors === true && classified.entries.every(isLossy)) return refused('bad-source');
  return namedSourceOf(classified, source, target) ?? refused('conflicted');
};

const isDirectoryAtFile = (stat: DiskStat, { kind, entries }: TrackedSource): boolean =>
  stat.isDirectory && kind === 'file' && isMergedFile(entries[0]);

// git finds no merged entry there, and reads the directory in its place as an empty one.
const isUnmergedGitlink = ({ unmergedGitlinks }: MoveIndex, source: FilePath): boolean =>
  unmergedGitlinks.has(keyOfPath(source));

// A gitlink with anything but a directory on disk moves as a file. A directory at a merged file was
// refused before: the merged entry that has one is a gitlink.
const submoduleSourceOf = (
  stat: DiskStat,
  { kind, entries: [entry] }: TrackedSource,
  source: FilePath,
  target: FilePath,
): TrackedNamed | undefined =>
  stat.isDirectory && kind === 'file' && isStageZero(entry)
    ? { kind: 'submodule', source, target, entry }
    : undefined;

// git refuses an unmerged file; the unmerged members of a directory are met one by one.
const namedSourceOf = (
  { kind, entries }: TrackedSource,
  source: FilePath,
  target: FilePath,
): TrackedNamed | undefined => {
  if (kind === 'directory') return { kind, source, target, members: inIndexOrder(entries) };
  const [entry] = entries;
  return isStageZero(entry) ? { kind, source, target, entry } : undefined;
};

const inIndexOrder = (entries: ReadonlyArray<IndexEntry>): ReadonlyArray<IndexEntry> =>
  [...entries].sort((a, b) => compareBytes(pathBytesOf(a), pathBytesOf(b)));

/** Whether each member is a directory on disk; `undefined` for one that is absent. */
type Presence = ReadonlyMap<FilePath, boolean | undefined>;

interface MemberFacts {
  readonly presence: Presence;
  readonly beyondLink: boolean;
  readonly isTargetClaimed: (member: IndexEntry) => boolean;
}

interface MemberFault {
  readonly skip: PlanSkipReason;
  /**
   * Under `skipErrors` a fault is collected, save for these: `leave` keeps the member without a
   * word, `throw` still refuses.
   */
  readonly under?: 'leave' | 'throw';
}

type MemberRule = (member: IndexEntry, facts: MemberFacts) => MemberFault | undefined;

const notAddressable: MemberRule = (member) =>
  isLossy(member) ? { skip: 'bad-source', under: 'leave' } : undefined;

// A skip-worktree member is meant to be absent: it moves in the index alone.
const absentFromDisk: MemberRule = (member, { presence }) =>
  presence.get(member.path) === undefined && !member.flags.skipWorktree
    ? { skip: 'bad-source' }
    : undefined;

// git refuses this whatever `skipErrors` says. A gitlink is meant to be a directory.
const isMergedFile = (entry: IndexEntry): boolean =>
  isStageZero(entry) && entry.mode !== FILE_MODE.GITLINK;

const directoryAtFile: MemberRule = (member, { presence }) =>
  presence.get(member.path) === true && isMergedFile(member)
    ? { skip: 'bad-source', under: 'throw' }
    : undefined;

const unmergedMember: MemberRule = (member) =>
  isStageZero(member) ? undefined : { skip: 'conflicted' };

const sharedTarget: MemberRule = (member, { isTargetClaimed }) =>
  isTargetClaimed(member) ? { skip: 'multiple-sources-same-target' } : undefined;

// Git renames the directory itself through the link and skips each member it
// cannot place.
const beyondLinkMember: MemberRule = (_member, { beyondLink }) =>
  beyondLink ? { skip: 'destination-beyond-symlink' } : undefined;

// Asked of a member that no rule before `onFilesOnly` faults: a directory at anything but a merged
// gitlink is a fault there.
const isCheckedOutGitlink = (member: IndexEntry, presence: Presence): boolean =>
  presence.get(member.path) === true;

// git tests a target for files only: it neither claims one for a gitlink nor refuses it one.
const onFilesOnly =
  (rule: MemberRule): MemberRule =>
  (member, facts) =>
    isCheckedOutGitlink(member, facts.presence) ? undefined : rule(member, facts);

// Read in order: the first rule that faults a member decides what is reported.
const MEMBER_RULES: ReadonlyArray<MemberRule> = [
  notAddressable,
  absentFromDisk,
  directoryAtFile,
  unmergedMember,
  onFilesOnly(sharedTarget),
  onFilesOnly(beyondLinkMember),
];

const faultOf = (member: IndexEntry, facts: MemberFacts): MemberFault | undefined => {
  for (const rule of MEMBER_RULES) {
    const fault = rule(member, facts);
    if (fault !== undefined) return fault;
  }
  return undefined;
};

const memberFactsOf = async (
  ctx: Context,
  members: ReadonlyArray<IndexEntry>,
  source: FilePath,
  target: FilePath,
  policy: PlanPolicy,
): Promise<MemberFacts> => ({
  presence: await presenceOfMembers(ctx, members),
  beyondLink: await destinationBeyondSymlink(ctx, policy.scanner, target),
  isTargetClaimed: (member) => policy.claimed.has(repath(member, source, target)),
});

interface MemberChecks {
  readonly faults: ReadonlyMap<IndexEntry, MemberFault | undefined>;
  readonly isGitlink: (member: IndexEntry) => boolean;
}

const planMembers = async (
  ctx: Context,
  directory: DirectorySource,
  opts: MvOptions,
  policy: PlanPolicy,
): Promise<SourceOutcome> => {
  const { kind, source, target, members } = directory;
  const facts = await memberFactsOf(ctx, members, source, target, policy);
  const faults = new Map(members.map((member) => [member, faultOf(member, facts)]));
  const isGitlink = (member: IndexEntry): boolean => isCheckedOutGitlink(member, facts.presence);
  const checks = { faults, isGitlink };
  const { skipped, gitlinks } = await takeInOrder(ctx, directory, checks, opts, policy);
  const { entries, retained } = partedByFault(members, faults);
  const files = entries.filter((entry) => !isGitlink(entry));
  claimFiles(policy, directory, files);
  return { item: { kind, source, target, entries, retained, gitlinks }, skipped };
};

const partedByFault = (
  members: ReadonlyArray<IndexEntry>,
  faults: MemberChecks['faults'],
): Pick<PlannedDirectory, 'entries' | 'retained'> => {
  // The rules fault every member that is unmerged or not addressable.
  const isSound = (member: IndexEntry): member is StageZeroEntry =>
    faults.get(member) === undefined;
  return {
    entries: members.filter(isSound),
    retained: members.filter((member) => !isSound(member)),
  };
};

const claimFiles = (
  { claimed }: PlanPolicy,
  { source, target }: DirectorySource,
  files: ReadonlyArray<IndexEntry>,
): void => {
  for (const file of files) claimed.add(repath(file, source, target));
};

// git takes the members one by one: the first it dies on, for whichever reason, is the one reported.
const takeInOrder = async (
  ctx: Context,
  { source, target, members }: DirectorySource,
  { faults, isGitlink }: MemberChecks,
  opts: MvOptions,
  policy: PlanPolicy,
): Promise<{ readonly skipped: MvSkipped[]; readonly gitlinks: GitlinkMove[] }> => {
  const skipped: MvSkipped[] = [];
  const gitlinks: GitlinkMove[] = [];
  for (const member of members) {
    const fault = faults.get(member);
    skipped.push(...reportFault(fault, member, source, target, opts));
    if (fault !== undefined || !isGitlink(member)) continue;
    const to = repath(member, source, target);
    gitlinks.push(await checkedGitlinkMove(ctx, policy, member.path, to));
  }
  return { skipped, gitlinks };
};

const reportFault = (
  fault: MemberFault | undefined,
  member: IndexEntry,
  source: FilePath,
  target: FilePath,
  opts: MvOptions,
): ReadonlyArray<MvSkipped> => {
  if (fault === undefined) return [];
  if (fault.under === 'throw' || opts.skipErrors !== true) {
    // git names the member it refuses; one it cannot address, in the view a message can carry.
    throw refusal(fault.skip, member.path, repath(member, source, target));
  }
  return fault.under === 'leave' ? [] : [{ source: member.path, reason: fault.skip }];
};

/** Whether each name of a directory is itself a directory. */
type Listing = ReadonlyMap<string, boolean>;

// A directory that cannot be listed leaves each of its members to be asked for by name.
const LISTING_REFUSALS: ReadonlySet<string> = new Set([
  'FILE_NOT_FOUND',
  'NOT_A_DIRECTORY',
  'PERMISSION_DENIED',
]);

const listingOf = async (ctx: Context, directory: FilePath): Promise<Listing> => {
  try {
    const entries = await ctx.fs.readdir(workPath(ctx, directory));
    return new Map(entries.map(({ name, isDirectory }) => [name, isDirectory]));
  } catch (error) {
    if (error instanceof TsgitError && LISTING_REFUSALS.has(error.data.code)) return new Map();
    throw error;
  }
};

// One listing per directory costs a third of one `lstat` per member.
const presenceOfMembers = async (
  ctx: Context,
  members: ReadonlyArray<IndexEntry>,
): Promise<Presence> => {
  const listings = new Map<FilePath, Listing>();
  const presence = new Map<FilePath, boolean | undefined>();
  for (const { path } of members.filter(isAddressable)) {
    const parent = dirname(path) as FilePath;
    const listing = listings.get(parent) ?? (await listingOf(ctx, parent));
    // Stryker disable next-line CallExpression: equivalent — a directory listed again while nothing moves it answers the same; keeping the listing only spares a `readdir` per member.
    listings.set(parent, listing);
    presence.set(path, listing.get(leafName(path)) ?? (await isDirectoryByName(ctx, path)));
  }
  return presence;
};

// A case-insensitive or normalising disk lists a name it also answers to under another.
const isDirectoryByName = async (ctx: Context, path: FilePath): Promise<boolean | undefined> =>
  (await lstatOrUndefined(ctx, path))?.isDirectory;

const isAddressable = (entry: IndexEntry): boolean => !isLossy(entry);

interface DestinationCheck {
  readonly source: FilePath;
  readonly target: FilePath;
  readonly policy: PlanPolicy;
}

const refuseFileDestination = async (
  ctx: Context,
  { source, target, policy }: DestinationCheck,
): Promise<RefusedSource | undefined> => {
  const standing = await lstatOrUndefined(ctx, target);
  if (standing === undefined && (await beyondSymlink(policy.scanner, target))) {
    return { skip: 'destination-beyond-symlink', source, target };
  }
  // A target that `force` overwrites is not noted, so the next source bound for it overwrites too.
  if (standing !== undefined && !isCaseVariant(policy, source, target)) {
    return isOverwritten(policy, standing)
      ? undefined
      : { skip: 'destination-exists', source, target };
  }
  if (await isParentMissing(ctx, target)) {
    return { skip: 'destination-directory-missing', source, target };
  }
  return claimTarget(policy.claimed, source, target);
};

// git notes the target of each file it accepts, and refuses the next one bound for it.
const claimTarget = (
  claimed: Set<FilePath>,
  source: FilePath,
  target: FilePath,
): RefusedSource | undefined => {
  if (claimed.has(target)) return { skip: 'multiple-sources-same-target', source, target };
  claimed.add(target);
  return undefined;
};

// An existing destination is never this refusal: it reports as present or as a
// missing directory, whichever the plain checks decide.
const destinationBeyondSymlink = async (
  ctx: Context,
  scanner: LeadingPathScanner,
  target: FilePath,
): Promise<boolean> =>
  (await lstatOrUndefined(ctx, target)) === undefined && (await beyondSymlink(scanner, target));

type TrackedEntries = readonly [IndexEntry, ...IndexEntry[]];

interface TrackedSource {
  readonly kind: 'file' | 'directory';
  readonly entries: TrackedEntries;
}

type SourceClass = TrackedSource | { readonly kind: 'untracked' };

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

type DiskStat = NonNullable<Awaited<ReturnType<typeof lstatOrUndefined>>>;

const matchesKind = (stat: DiskStat, kind: 'file' | 'directory'): boolean => {
  if (kind === 'directory') return stat.isDirectory && !stat.isSymbolicLink;
  return isFileOrLink(stat);
};

const isFileOrLink = ({ isFile, isSymbolicLink }: DiskStat): boolean => isFile || isSymbolicLink;

interface PlanPolicy {
  readonly force: boolean;
  readonly ignoreCase: boolean;
  readonly scanner: LeadingPathScanner;
  /** The targets of the files and members accepted so far; a directory's own is not one. */
  readonly claimed: Set<FilePath>;
  /** git looks at `.gitmodules` once, for the first gitlink that gets that far. */
  readonly assertStaged: () => Promise<void>;
}

// One per call: neither the config nor the index changes under the index lock.
const planPolicyOf = async (
  ctx: Context,
  { read, indexMtime }: MoveIndex,
  opts: MvOptions,
): Promise<PlanPolicy> => ({
  force: opts.force === true,
  ignoreCase: (await readConfig(ctx)).core?.ignoreCase === true,
  scanner: createLeadingPathScanner(ctx),
  claimed: new Set(),
  assertStaged: lazily(() => assertGitmodulesStaged(ctx, { entries: read, indexMtime })),
});

// Git's escape: a file whose target is its own case variant is the same path on a
// case-insensitive store. A directory or a submodule has no such escape, nor `force`.
const isCaseVariant = ({ ignoreCase }: PlanPolicy, source: FilePath, target: FilePath): boolean =>
  ignoreCase && asciiLower(source) === asciiLower(target);

// git lets `force` take the place of a file or a link, never of a directory.
const isOverwritten = ({ force }: PlanPolicy, standing: DiskStat): boolean =>
  force && isFileOrLink(standing);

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
    case 'destination-directory-missing':
      return mvDestinationDirectoryMissing(source, target);
    case 'multiple-sources-same-target':
      return mvMultipleSourcesSameTarget(source, target);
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

const isParentMissing = async (ctx: Context, target: FilePath): Promise<boolean> => {
  // `dirname` of a validated path is a prefix of it — still a valid repo path.
  const parent = dirname(target) as FilePath;
  // Stryker disable next-line StringLiteral: equivalent — parent is never this literal, and when parent === '' the work-tree root makes isDirectoryOnDisk('') true, so any comparison literal answers the same (the `!== ''` short-circuit only spares a redundant lstat)
  return parent !== '' && !(await isDirectoryOnDisk(ctx, parent));
};

export const assertParentDirectory = async (
  ctx: Context,
  source: FilePath,
  target: FilePath,
): Promise<void> => {
  if (await isParentMissing(ctx, target)) throw mvDestinationDirectoryMissing(source, target);
};

export type { MoveIndex, Plan, PlanItem };
