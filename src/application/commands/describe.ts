/**
 * Tier-1 `describe` command — name a commit by its nearest reachable tag,
 * faithful to `git describe` (ADR-249). Returns structured data only: the chosen
 * ref, its describe short-name, the commit distance, the target oid, and the
 * exact/dirty flags. The library renders no line and abbreviates no oid —
 * assembling `<name>-<distance>-g<abbrev>` is the caller's responsibility.
 */
import {
  cannotDescribe,
  describeNeitherCommitNorBlob,
  noAnnotatedNames,
  noExactMatch,
  noNames,
  noReachableNames,
} from '../../domain/commands/error.js';
import {
  buildNameFilter,
  type Candidate,
  compareCandidates,
  type DescribeName,
  describeName,
  shouldReplaceName,
} from '../../domain/describe/index.js';
import { TsgitError } from '../../domain/error.js';
import type { Commit, GitObject, ObjectId, RefName } from '../../domain/objects/index.js';
import { RefName as RefNameFactory } from '../../domain/objects/object-id.js';
import { workTreeRequired } from '../../domain/repository/error.js';
import type { Context } from '../../ports/context.js';
import { enumerateRefs } from '../primitives/enumerate-refs.js';
import {
  commitDateWalk,
  type DateWalkStep,
  selectParents,
} from '../primitives/internal/commit-date-walk.js';
import { type PeelOutcome, peelChain, tagHop } from '../primitives/internal/peel-chain.js';
import { type PeeledRef, peelRefToCommit } from '../primitives/internal/peel-ref-to-commit.js';
import { readObject } from '../primitives/read-object.js';
import { getRefStore } from '../primitives/ref-store.js';
import { refusingObjectReadFault, resolveCommitIshObject } from './internal/commit-ish.js';
import {
  type ContainsPlan,
  type DescribeOptions,
  parseContainsOptions,
  parseDescribeOptions,
  type ResolvedDescribePlan,
} from './internal/describe-options.js';
import { assertOperationalRepository } from './internal/repo-state.js';
import { NO_PAIRING } from './internal/status-rename-pairing.js';
import { type NameRevResult, nameRevPeeled } from './name-rev.js';
import { statusForDirtyCheck } from './status.js';

export type { DescribeOptions };

export interface DescribeResult {
  /** Chosen ref (a tag, or any ref under `all`); `undefined` on the `always` fallback. */
  readonly tag: RefName | undefined;
  /** Describe short-name (`v2.0`, `heads/main`); `''` on the `always` fallback. */
  readonly name: string;
  /** Commits between the chosen ref and the target (`0` when exact). */
  readonly distance: number;
  /** Full 40-hex oid of the described commit; the caller abbreviates it. */
  readonly oid: ObjectId;
  /** `true` when the target itself carries the chosen tag. */
  readonly exact: boolean;
  /** `true` when HEAD's working tree had tracked changes (`dirty`/`broken`). */
  readonly dirty: boolean;
}

const DEFAULT_REV = 'HEAD';
const TAGS_PREFIX = 'refs/tags/';

/** git's describe: a commit at any depth, or a blob the name itself holds — never a blob behind a tag. */
const describable = (named: ObjectId, peeled: PeelOutcome<GitObject>): boolean =>
  peeled.result.type === 'commit' || (peeled.result.type === 'blob' && peeled.id === named);

/**
 * git's `describe`: the named object (a ref's winner or an object name alike) is read
 * and peeled; one that does not read, does not peel, or ends on anything but a commit
 * or a blob is neither a commit nor a blob.
 */
const resolveDescribeTarget = async (ctx: Context, revision: string): Promise<ObjectId> => {
  const named = await resolveCommitIshObject(ctx, revision);
  const peeled = await peelDescribeTarget(ctx, named, revision);
  if (!describable(named, peeled)) throw describeNeitherCommitNorBlob(revision);
  return peeled.id;
};

const peelDescribeTarget = (
  ctx: Context,
  named: ObjectId,
  revision: string,
): Promise<PeelOutcome<GitObject>> =>
  refusingObjectReadFault(
    () => peelChain(ctx, named, readObject, tagHop),
    () => describeNeitherCommitNorBlob(revision),
  );

export function describe(
  ctx: Context,
  rev: string | undefined,
  opts: DescribeOptions & { contains: true },
): Promise<NameRevResult | undefined>;
export function describe(
  ctx: Context,
  rev?: string,
  opts?: DescribeOptions,
): Promise<DescribeResult>;
export async function describe(
  ctx: Context,
  rev?: string,
  opts: DescribeOptions = {},
): Promise<DescribeResult | NameRevResult | undefined> {
  await assertOperationalRepository(ctx);
  if (opts.contains === true) return describeContains(ctx, rev, parseContainsOptions(opts));
  const plan = parseDescribeOptions(opts, rev !== undefined);
  const target = await resolveDescribeTarget(ctx, rev ?? DEFAULT_REV);
  const dirty = await computeDirty(ctx, plan);
  const nameMap = await buildNameMap(ctx, plan);
  const minPriority = minQualifyingPriority(plan);

  const exact = nameMap.get(target);
  if (exact !== undefined && exact.priority >= minPriority) {
    return tagResult(exact.name, 0, target, dirty, plan.all);
  }
  if (plan.maxCandidates === 0) {
    if (plan.always) return alwaysResult(target, dirty);
    throw noExactMatch(target);
  }

  const { best, sawUnannotated } = await selectNearest(ctx, target, nameMap, plan, minPriority);
  if (best !== undefined) {
    return tagResult(best.name, best.depth, target, dirty, plan.all);
  }
  if (plan.always) return alwaysResult(target, dirty);
  if (nameMap.size === 0) throw noNames(target);
  throw sawUnannotated ? noAnnotatedNames(target) : noReachableNames(target);
}

// `--contains`: git runs `name-rev --tags --no-undefined` (all refs under `all`,
// `match`/`exclude` mapped to `refs/tags/<pat>`); `always` turns the refusal back
// into an `undefined`-ref result (the caller renders the oid). An argument
// name-rev skips is skipped here too.
const describeContains = async (
  ctx: Context,
  rev: string | undefined,
  plan: ContainsPlan,
): Promise<NameRevResult | undefined> => {
  const useTags = !plan.all;
  // Under `all`, git passes no `--refs`/`--exclude` (every ref is a source); under
  // default mode each pattern is scoped to `refs/tags/`.
  const scope = (patterns: ReadonlyArray<string>): ReadonlyArray<string> =>
    useTags ? patterns.map((pattern) => `${TAGS_PREFIX}${pattern}`) : [];
  const result = await nameRevPeeled(ctx, rev, {
    tags: useTags,
    refs: scope(plan.include),
    exclude: scope(plan.exclude),
  });
  if (result === undefined) return undefined;
  if (result.ref === undefined && !plan.always) throw cannotDescribe(result.oid);
  return result;
};

const minQualifyingPriority = (plan: ResolvedDescribePlan): number => {
  if (plan.all) return 0;
  return plan.tags ? 1 : 2;
};

const tagResult = (
  name: string,
  distance: number,
  oid: ObjectId,
  dirty: boolean,
  all: boolean,
): DescribeResult => ({
  tag: RefNameFactory.from(all ? `refs/${name}` : `${TAGS_PREFIX}${name}`),
  name,
  distance,
  oid,
  exact: distance === 0,
  dirty,
});

const alwaysResult = (oid: ObjectId, dirty: boolean): DescribeResult => ({
  tag: undefined,
  name: '',
  distance: 0,
  oid,
  exact: false,
  dirty,
});

// Dirtiness is `git diff-index HEAD` over every tracked `status` column: a
// staged or unstaged change (every `changes` record carries at least one) or an
// unmerged path (a mid-merge index is dirty). Untracked files are a separate
// `status` field and never count (git's `--dirty`).
const computeDirty = async (ctx: Context, plan: ResolvedDescribePlan): Promise<boolean> => {
  if (!plan.dirty && !plan.broken) return false;
  try {
    const state = await statusForDirtyCheck(ctx, { diffConfig: 'none', pairing: NO_PAIRING });
    return state.changes.length > 0 || state.unmerged.length > 0;
  } catch (err) {
    // `--broken` tolerates ANY failure to read the working tree — including a
    // repository that has no working tree at all, where the delegate refuses —
    // and reports it dirty-broken instead of refusing (git appends `-broken`
    // and exits 0 there). Without `broken`, a work-tree refusal is re-labelled
    // as describe's own: the caller asked `describe --dirty`, not `status`.
    if (plan.broken) return true;
    if (err instanceof TsgitError && err.data.code === 'WORK_TREE_REQUIRED') {
      throw workTreeRequired('describe --dirty');
    }
    throw err;
  }
};

/** Build the commit→name map from the relevant refs, deduped per commit. */
const buildNameMap = async (
  ctx: Context,
  plan: ResolvedDescribePlan,
): Promise<Map<ObjectId, DescribeName>> => {
  const refs = [...(await enumerateRefs(ctx))]
    .filter((ref) => ref !== 'HEAD' && (plan.all || ref.startsWith(TAGS_PREFIX)))
    .sort();
  const filter = buildNameFilter(plan.include, plan.exclude);
  const store = getRefStore(ctx);
  const map = new Map<ObjectId, DescribeName>();
  for (const ref of refs) {
    const resolved = await store.resolveDirect(ref);
    if (resolved.kind !== 'direct') continue;
    const peeled = await peelRefToCommit(ctx, resolved.id);
    if (peeled === undefined) continue;
    const shortName = describeName(ref, plan.all);
    if (!filter.matches(shortName)) continue;
    const incoming = nameOf(ref, shortName, peeled);
    const existing = map.get(peeled.commit.id);
    if (existing === undefined || shouldReplaceName(existing, incoming)) {
      map.set(peeled.commit.id, incoming);
    }
  }
  return map;
};

const nameOf = (ref: RefName, shortName: string, peeled: PeeledRef): DescribeName => {
  const underTags = ref.startsWith(TAGS_PREFIX);
  const priority = underTags ? (peeled.viaTag ? 2 : 1) : 0;
  return { name: shortName, priority, taggerDate: peeled.taggerDate };
};

interface SelectionOutcome {
  readonly best: Candidate | undefined;
  readonly sawUnannotated: boolean;
}

/**
 * Date-ordered walk reproducing git's nearest-tag search. Drives the shared
 * `commitDateWalk` core (first-parent honoured) and layers describe's policy:
 * every popped commit advances the depth of each candidate it does not reach,
 * until the candidate set is frozen the moment every slot — or every name — is
 * taken (git's `gave_up_on`). The frozen set is sorted on its partial depths
 * (git's `compare_pt`) to pick the winner, whose depth is then finalised by
 * walking the remainder advancing the winner alone (git's
 * `finish_depth_computation`). git's secondary "covered path" break is omitted:
 * it cannot change the winner or its finalised depth, only the commits traversed.
 */
const ANNOTATED_PRIORITY = 2;

const coveredByAllMinDepth = (
  candidates: ReadonlyArray<Candidate>,
  reached: ReadonlySet<number> | undefined,
): boolean => {
  if (reached === undefined) return false;
  const minDepth = Math.min(...candidates.map((candidate) => candidate.depth));
  // equivalent-mutant: once every min-depth candidate covers the last path the
  // elected tag and its depth are fixed, so widening this to "all candidates"
  // only delays the break — output is identical, only traversal count differs.
  return candidates.every(
    (candidate) => candidate.depth !== minDepth || reached.has(candidate.foundOrder),
  );
};

type NameRegistration = {
  readonly annotated: number;
  readonly skippedLowPriority: boolean;
};

const registerName = (
  named: DescribeName,
  minPriority: number,
  oid: ObjectId,
  depth: number,
  candidates: Candidate[],
  reach: Map<ObjectId, Set<number>>,
): NameRegistration => {
  if (named.priority < minPriority) {
    return { annotated: 0, skippedLowPriority: true };
  }
  const index = candidates.length;
  candidates.push({ name: named.name, commitOid: oid, depth, foundOrder: index });
  reachSet(reach, oid).add(index);
  // Stryker disable next-line BooleanLiteral: equivalent — skippedLowPriority feeds only
  // tally.sawUnannotated, consulted solely when best === undefined; a registered candidate
  // makes best defined, so this branch's flag is never observed.
  return { annotated: named.priority === ANNOTATED_PRIORITY ? 1 : 0, skippedLowPriority: false };
};

const frontierCovered = (
  reach: Map<ObjectId, Set<number>>,
  winner: Candidate,
  step: DateWalkStep,
  poppedOid: ObjectId,
): boolean => {
  if (reach.get(poppedOid)?.has(winner.foundOrder) !== true) return false;
  // Stryker disable next-line ArrowFunction,ConditionalExpression: equivalent — an always-falsy callback only delays this finalisation early-break to an empty frontier; by then the winner covers every remaining commit so its finalised depth is unchanged (traversal differs, output identical). Inverting the equality fires the break early and is killed by an example test.
  return step.frontier().every((oid) => reach.get(oid)?.has(winner.foundOrder) === true);
};

const lastPathCovered = (
  annotatedCount: number,
  step: DateWalkStep,
  candidates: ReadonlyArray<Candidate>,
  reached: ReadonlySet<number> | undefined,
): boolean => annotatedCount > 0 && step.frontierEmpty && coveredByAllMinDepth(candidates, reached);

type SelectionTally = {
  annotatedCount: number;
  sawUnannotated: boolean;
};

type CollectStepInput = {
  readonly step: DateWalkStep;
  readonly depth: number;
  readonly nameMap: ReadonlyMap<ObjectId, DescribeName>;
  readonly minPriority: number;
  readonly candidates: Candidate[];
  readonly reach: Map<ObjectId, Set<number>>;
  readonly tally: SelectionTally;
  readonly firstParent: boolean;
};

const collectStep = (input: CollectStepInput): boolean => {
  const { step, candidates, reach, tally } = input;
  const oid = step.commit.id;
  const named = input.nameMap.get(oid);
  if (named !== undefined) {
    const registration = registerName(
      named,
      input.minPriority,
      oid,
      input.depth,
      candidates,
      reach,
    );
    tally.annotatedCount += registration.annotated;
    // Stryker disable next-line ConditionalExpression: equivalent — sawUnannotated is read
    // only when best === undefined; reaching this line means a name was seen, and if none
    // registered it was low-priority (flag already true), so forcing true changes nothing.
    tally.sawUnannotated = tally.sawUnannotated || registration.skippedLowPriority;
  }
  incrementUnreached(candidates, reach.get(oid));
  propagateReach(reach, step.commit, input.firstParent);
  return lastPathCovered(tally.annotatedCount, step, candidates, reach.get(oid));
};

const frozen = (
  candidates: ReadonlyArray<Candidate>,
  maxCandidates: number,
  totalNames: number,
): boolean => candidates.length === maxCandidates || candidates.length === totalNames;

const advanceWinner = (
  reach: Map<ObjectId, Set<number>>,
  winner: Candidate,
  step: DateWalkStep,
  firstParent: boolean,
): boolean => {
  finishWinner(reach, step.commit, winner, firstParent);
  return frontierCovered(reach, winner, step, step.commit.id);
};

const selectNearest = async (
  ctx: Context,
  target: ObjectId,
  nameMap: ReadonlyMap<ObjectId, DescribeName>,
  plan: ResolvedDescribePlan,
  minPriority: number,
): Promise<SelectionOutcome> => {
  const totalNames = nameMap.size;
  const reach = new Map<ObjectId, Set<number>>();
  const candidates: Candidate[] = [];
  let counter = 0;
  const tally: SelectionTally = { annotatedCount: 0, sawUnannotated: false };
  let winner: Candidate | undefined;

  for await (const step of commitDateWalk(ctx, {
    from: [target],
    firstParent: plan.firstParent,
    // git describe checks its stop conditions before parsing any parent.
    parentReads: 'after-yield',
  })) {
    if (winner === undefined && frozen(candidates, plan.maxCandidates, totalNames)) {
      winner = pickNearest(candidates);
      if (winner === undefined) break;
    }
    // Stryker disable next-line BlockStatement: equivalent — post-freeze the winner is
    // elected; the fall-through collectStep finalises the winner's depth via the same
    // incrementUnreached-over-winner + propagateReach as advanceWinner and only registers
    // unobservable extra candidates, so name, distance and traversal are identical.
    if (winner !== undefined) {
      if (advanceWinner(reach, winner, step, plan.firstParent)) break;
      continue;
    }
    counter += 1;
    if (
      collectStep({
        step,
        depth: counter - 1,
        nameMap,
        minPriority,
        candidates,
        reach,
        tally,
        firstParent: plan.firstParent,
      })
    ) {
      break;
    }
  }

  return { best: winner ?? pickNearest(candidates), sawUnannotated: tally.sawUnannotated };
};

/** git's `compare_pt`: nearest (smallest depth) first, ties broken by found order. */
const pickNearest = (candidates: ReadonlyArray<Candidate>): Candidate | undefined =>
  [...candidates].sort(compareCandidates)[0];

/** Advance only the winner's depth (git's `finish_depth_computation`), still spreading reach. */
const finishWinner = (
  reach: Map<ObjectId, Set<number>>,
  commit: Commit,
  winner: Candidate,
  firstParent: boolean,
): void => {
  incrementUnreached([winner], reach.get(commit.id));
  propagateReach(reach, commit, firstParent);
};

const incrementUnreached = (
  candidates: ReadonlyArray<Candidate>,
  reached: Set<number> | undefined,
): void => {
  for (const candidate of candidates) {
    if (reached === undefined || !reached.has(candidate.foundOrder)) candidate.depth += 1;
  }
};

/** Spread a commit's reachability set to the parents the walk follows. */
const propagateReach = (
  reach: Map<ObjectId, Set<number>>,
  commit: Commit,
  firstParent: boolean,
): void => {
  const reachedHere = reach.get(commit.id);
  if (reachedHere === undefined) return;
  for (const parent of selectParents(commit, firstParent)) {
    const parentReach = reachSet(reach, parent);
    for (const index of reachedHere) parentReach.add(index);
  }
};

const reachSet = (reach: Map<ObjectId, Set<number>>, oid: ObjectId): Set<number> => {
  let set = reach.get(oid);
  if (set === undefined) {
    set = new Set<number>();
    reach.set(oid, set);
  }
  return set;
};
