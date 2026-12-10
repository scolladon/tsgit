import { afterEach, describe, expect, it, type MockInstance, vi } from 'vitest';

import { createCommit } from '../../../../src/application/primitives/create-commit.js';
import * as readCommitGraphModule from '../../../../src/application/primitives/internal/read-commit-graph.js';
import * as readCommitMetaModule from '../../../../src/application/primitives/internal/read-commit-meta.js';
import {
  inMergeBases,
  mergeBase,
  mergeBasesFrom,
  mergeBasesOf,
  reduceHeads,
  tryMergeBasesOf,
} from '../../../../src/application/primitives/merge-base.js';
import { readObject } from '../../../../src/application/primitives/read-object.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import { writeTree } from '../../../../src/application/primitives/write-tree.js';
import { TsgitError } from '../../../../src/domain/error.js';
import type {
  AuthorIdentity,
  Commit,
  FileMode,
  ObjectId,
  ObjectType,
  Tree,
} from '../../../../src/domain/objects/index.js';
import { treeEntry } from '../../../../src/domain/objects/tree.js';
import { computeLooseObjectPath } from '../../../../src/domain/storage/loose-path.js';
import type { Context } from '../../../../src/ports/context.js';
import { buildSeededContext, instrumentedContext, writeCommitGraph } from './fixtures.js';

const OBJECT_STORE_READ = /\/objects\/(pack\/|[0-9a-f]{2}\/)/;

const objectStoreReadPaths = (
  calls: ReadonlyArray<{ readonly method: string; readonly path: string }>,
): ReadonlyArray<string> =>
  calls
    .filter((call) => call.method === 'read' && OBJECT_STORE_READ.test(call.path))
    .map((c) => c.path);

/** Every oid the walk asked `readCommitMeta` about — the per-call memo means
 *  each consulted commit appears exactly once, so the set pins the walk's
 *  reach without depending on where the bytes came from. */
const consultedIds = (
  spy: MockInstance<typeof readCommitMetaModule.readCommitMeta>,
): ReadonlySet<ObjectId> => new Set(spy.mock.calls.map(([, id]) => id));

const asCommits = async (ctx: Context, ids: ReadonlyArray<ObjectId>): Promise<Commit[]> => {
  const commits: Commit[] = [];
  for (const id of ids) {
    const object = await readObject(ctx, id);
    if (object.type !== 'commit') throw new Error('expected a commit');
    commits.push(object);
  }
  return commits;
};

const AUTHOR: AuthorIdentity = {
  name: 'Alice',
  email: 'a@a.com',
  timestamp: 1700000000,
  timezoneOffset: '+0000',
};

const emptyTree = async (ctx: Context): Promise<ObjectId> => {
  const tree: Tree = { type: 'tree', entries: [], id: '' as ObjectId };
  return writeObject(ctx, tree);
};

const commitNamed = async (
  ctx: Context,
  treeId: ObjectId,
  ts: number,
  parents: ObjectId[],
  message: string,
): Promise<ObjectId> =>
  createCommit(ctx, {
    tree: treeId,
    parents,
    author: { ...AUTHOR, timestamp: ts },
    committer: { ...AUTHOR, timestamp: ts },
    message,
  });

const commitWith = async (
  ctx: Context,
  treeId: ObjectId,
  ts: number,
  parents: ObjectId[],
): Promise<ObjectId> => commitNamed(ctx, treeId, ts, parents, `c${ts}`);

const TAGGER: AuthorIdentity = { ...AUTHOR, timestamp: 1700000000 };

/** An annotated tag naming `target` under the header `type` — which need not be the target's own. */
const tagOf = (ctx: Context, target: ObjectId, type: ObjectType): Promise<ObjectId> =>
  writeObject(ctx, {
    type: 'tag',
    id: '' as ObjectId,
    data: {
      object: target,
      objectType: type,
      tagName: 't',
      tagger: TAGGER,
      message: 'm\n',
      extraHeaders: [],
    },
  });

const buildLinear = async (
  ctx: Awaited<ReturnType<typeof buildSeededContext>>,
  n: number,
): Promise<ObjectId[]> => {
  const treeId = await emptyTree(ctx);
  const ids: ObjectId[] = [];
  let parent: ObjectId[] = [];
  for (let i = 0; i < n; i += 1) {
    const id = await commitWith(ctx, treeId, 1700000000 + i, parent);
    ids.push(id);
    parent = [id];
  }
  return ids;
};

const buildDiamond = async (
  ctx: Awaited<ReturnType<typeof buildSeededContext>>,
): Promise<{ a: ObjectId; b: ObjectId; c: ObjectId; d: ObjectId }> => {
  const treeId = await emptyTree(ctx);
  const a = await commitWith(ctx, treeId, 1, []);
  const b = await commitWith(ctx, treeId, 2, [a]);
  const c = await commitWith(ctx, treeId, 3, [a]);
  const d = await commitWith(ctx, treeId, 4, [b, c]);
  return { a, b, c, d };
};

/**
 * Criss-cross: D and E each merge both of A's children B and C, so the best
 * common ancestors of D and E are {B, C} (A is redundant — reachable from both).
 */
const buildCrissCross = async (
  ctx: Awaited<ReturnType<typeof buildSeededContext>>,
): Promise<{ a: ObjectId; b: ObjectId; c: ObjectId; d: ObjectId; e: ObjectId }> => {
  const treeId = await emptyTree(ctx);
  const a = await commitWith(ctx, treeId, 1, []);
  const b = await commitWith(ctx, treeId, 2, [a]);
  const c = await commitWith(ctx, treeId, 3, [a]);
  const d = await commitWith(ctx, treeId, 4, [b, c]);
  const e = await commitWith(ctx, treeId, 5, [c, b]);
  return { a, b, c, d, e };
};

/**
 * Retry `buildCrissCross`'s shape with a varying salt until C's oid is NOT the
 * lexicographically smallest of {B, C} — the newest-base (single-result) and
 * oid-sorted ({ all: true }) rules then genuinely disagree, rather than
 * coincidentally aligning for one particular hash.
 */
const buildCrissCrossWithDisagreeingOrders = async (
  ctx: Context,
): Promise<{ b: ObjectId; c: ObjectId; d: ObjectId; e: ObjectId }> => {
  const treeId = await emptyTree(ctx);
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const salt = attempt * 10;
    const a = await commitWith(ctx, treeId, 1000 + salt, []);
    const b = await commitWith(ctx, treeId, 2000 + salt, [a]);
    const c = await commitWith(ctx, treeId, 3000 + salt, [a]);
    const d = await commitWith(ctx, treeId, 4000 + salt, [b, c]);
    const e = await commitWith(ctx, treeId, 5000 + salt, [c, b]);
    const [lexSmallest] = [b, c].sort() as [ObjectId, ObjectId];
    if (c !== lexSmallest) return { b, c, d, e };
  }
  throw new Error('could not build a disagreeing criss-cross after 200 attempts');
};

/**
 * Build a parent←child pair where the child oid sorts lexicographically AFTER
 * its parent, so the self-base reduce must keep the child (the maximal element)
 * rather than surfacing the lex-smaller parent.
 */
const buildChildAfterParent = async (
  ctx: Context,
): Promise<{ child: ObjectId; parent: ObjectId }> => {
  const treeId = await emptyTree(ctx);
  let ts = 2_000_000_000;
  for (let attempt = 0; attempt < 200; attempt += 1, ts += 1) {
    const parent = await commitWith(ctx, treeId, ts, []);
    const child = await commitWith(ctx, treeId, ts + 1_000_000, [parent]);
    if (child > parent) return { child, parent };
  }
  throw new Error('could not build child-after-parent pair');
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('mergeBase', () => {
  describe('Given a single commit [c]', () => {
    describe('When mergeBase', () => {
      it('Then returns [c] (self base)', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const [c0] = await buildLinear(ctx, 1);

        // Act
        const result = await mergeBase(ctx, [c0!]);

        // Assert
        expect(result).toEqual([c0]);
      });
    });
  });

  describe('Given commits [a, a]', () => {
    describe('When mergeBase', () => {
      it('Then returns [a] (self base via reduce)', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const [c0] = await buildLinear(ctx, 1);

        // Act
        const result = await mergeBase(ctx, [c0!, c0!]);

        // Assert
        expect(result).toEqual([c0]);
      });
    });
  });

  describe('Given [child, child] where the commit has a lex-smaller parent', () => {
    describe('When mergeBase', () => {
      it('Then returns [child] without walking a single commit', async () => {
        // Arrange — git answers a commit compared against itself from the
        // arguments alone, deliberately leaving it unflagged so there is
        // nothing to clean up; nothing below it is ever consulted, and the
        // lex-smaller parent can therefore never surface.
        const ctx = await buildSeededContext();
        const { child, parent } = await buildChildAfterParent(ctx);
        const consult = vi.spyOn(readCommitMetaModule, 'readCommitMeta');

        // Act
        const result = await mergeBase(ctx, [child, child]);

        // Assert
        expect(result).toEqual([child]);
        expect(result).not.toContain(parent);
        expect(consultedIds(consult)).toEqual(new Set());
      });
    });
  });

  describe('Given linear A←B←C←D', () => {
    describe('When mergeBase([D, B])', () => {
      it('Then returns [B]', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const [, b, , d] = await buildLinear(ctx, 4);

        // Act
        const result = await mergeBase(ctx, [d!, b!]);

        // Assert
        expect(result).toEqual([b]);
      });
    });
  });

  describe('Given linear A←B←C', () => {
    describe('When mergeBase([C, A])', () => {
      it('Then returns [A]', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const [a, , c] = await buildLinear(ctx, 3);

        // Act
        const result = await mergeBase(ctx, [c!, a!]);

        // Assert
        expect(result).toEqual([a]);
      });
    });

    describe('When mergeBase([C, A], { all: true })', () => {
      it('Then returns [A] (single LCA as a one-element array)', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const [a, , c] = await buildLinear(ctx, 3);

        // Act
        const result = await mergeBase(ctx, [c!, a!], { all: true });

        // Assert
        expect(result).toEqual([a]);
      });
    });
  });

  describe('Given a diamond A←{B,C}←D', () => {
    describe('When mergeBase([B, C])', () => {
      it('Then returns [A]', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { a, b, c } = await buildDiamond(ctx);

        // Act
        const result = await mergeBase(ctx, [b, c]);

        // Assert
        expect(result).toEqual([a]);
      });
    });
  });

  describe('Given a criss-cross with two best common ancestors B (older) and C (newer)', () => {
    describe('When mergeBase([D, E]) (default truncates)', () => {
      it('Then returns the newest base, not the lexicographically smallest', async () => {
        // Arrange — B (date 2) and C (date 3) are both valid bases; the
        // newest-date base wins the single-result rule regardless of oid order.
        const ctx = await buildSeededContext();
        const { a, c, d, e } = await buildCrissCross(ctx);

        // Act
        const result = await mergeBase(ctx, [d, e]);

        // Assert
        expect(result).toEqual([c]);
        expect(result).not.toContain(a);
      });
    });

    describe('When mergeBase([D, E], { all: true })', () => {
      it('Then returns C then B, newest first as git prints them, without the redundant A', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { a, b, c, d, e } = await buildCrissCross(ctx);
        const expected = [c, b];

        // Act
        const result = await mergeBase(ctx, [d, e], { all: true });

        // Assert
        expect(result).toEqual(expected);
        expect(result).not.toContain(a);
      });
    });
  });

  describe('Given a criss-cross whose newest base is not the lexicographically smallest', () => {
    describe('When mergeBase runs both without and with { all: true }', () => {
      it('Then { all: true } lists the single result first, as git merge-base --all does', async () => {
        // Arrange — retry with a varying salt until the newest base's oid is
        // NOT the lexicographically smallest of {B, C}, so a list sorted by oid
        // could not coincidentally match git's newest-first order.
        const ctx = await buildSeededContext();
        const { b, c, d, e } = await buildCrissCrossWithDisagreeingOrders(ctx);

        // Act
        const single = await mergeBase(ctx, [d, e]);
        const all = await mergeBase(ctx, [d, e], { all: true });

        // Assert
        expect(single).toEqual([c]);
        expect(all).toEqual([c, b]);
        expect(all[0]).toEqual(single[0]);
      });
    });
  });

  describe('Given two unrelated histories', () => {
    describe('When mergeBase([x, y])', () => {
      it('Then returns []', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const treeId = await emptyTree(ctx);
        const x = await commitWith(ctx, treeId, 1, []);
        const y = await commitWith(ctx, treeId, 2, []);

        // Act
        const result = await mergeBase(ctx, [x, y]);

        // Assert
        expect(result).toEqual([]);
      });
    });

    describe('When mergeBase([x, y], { all: true })', () => {
      it('Then returns [] (both-frontiers-stale exit)', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const treeId = await emptyTree(ctx);
        const x = await commitWith(ctx, treeId, 1, []);
        const y = await commitWith(ctx, treeId, 2, []);

        // Act
        const result = await mergeBase(ctx, [x, y], { all: true });

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given an empty commit list', () => {
    describe('When mergeBase([])', () => {
      it('Then throws INVALID_WALK_INPUT with a reason', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const sut = mergeBase;

        // Act
        try {
          await sut(ctx, []);
          throw new Error('expected throw');
        } catch (err) {
          // Assert
          expect(err).toBeInstanceOf(TsgitError);
          if (!(err instanceof TsgitError)) throw err;
          expect(err.data.code).toBe('INVALID_WALK_INPUT');
          expect(err.data.code === 'INVALID_WALK_INPUT' && err.data.reason).toBe(
            'mergeBase requires at least one commit',
          );
        }
      });
    });
  });

  describe('Given an annotated tag of a commit', () => {
    describe('When mergeBase([commit, tag])', () => {
      it('Then the tag is peeled to the commit it names', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const [c0] = await buildLinear(ctx, 1);
        const tag = await tagOf(ctx, c0!, 'commit');
        const sut = mergeBase;

        // Act
        const result = await sut(ctx, [c0!, tag]);

        // Assert
        expect(result).toEqual([c0]);
      });
    });
  });

  describe('Given a base C and its parent B both common to two tips', () => {
    describe('When mergeBase([x, y], { all: true })', () => {
      it('Then prunes the deeper ancestor via STALE and returns only [C]', async () => {
        // Arrange — A←B←C, then X and Y both fork off C. Common ancestors are
        // {C, B, A}; only C is a best base, B and A are pruned by STALE.
        const ctx = await buildSeededContext();
        const treeId = await emptyTree(ctx);
        const a = await commitWith(ctx, treeId, 1, []);
        const b = await commitWith(ctx, treeId, 2, [a]);
        const c = await commitWith(ctx, treeId, 3, [b]);
        const x = await commitWith(ctx, treeId, 4, [c]);
        const y = await commitWith(ctx, treeId, 5, [c]);

        // Act
        const result = await mergeBase(ctx, [x, y], { all: true });

        // Assert
        expect(result).toEqual([c]);
        expect(result).not.toContain(b);
        expect(result).not.toContain(a);
      });
    });
  });

  describe('Given a diamond whose ancestor has a newer timestamp than its children', () => {
    describe('When mergeBase([B, C])', () => {
      it('Then the date-ordered queue still returns the correct base [A]', async () => {
        // Arrange — clock skew: A is timestamped far in the future relative to
        // B and C, so the priority queue pops A early; flags + STALE must still
        // yield the right base regardless of pop order.
        const ctx = await buildSeededContext();
        const treeId = await emptyTree(ctx);
        const a = await commitWith(ctx, treeId, 9_000_000_000, []);
        const b = await commitWith(ctx, treeId, 10, [a]);
        const c = await commitWith(ctx, treeId, 20, [a]);

        // Act
        const result = await mergeBase(ctx, [b, c]);

        // Assert
        expect(result).toEqual([a]);
      });
    });
  });

  describe('Given two sibling commits sharing the same committer timestamp', () => {
    describe('When mergeBase([B, C])', () => {
      it('Then the queue tie-breaks by discovery order and still returns [A]', async () => {
        // Arrange — B and C share committer timestamp 200 (forcing the queue's
        // insertion-order tie-break) but carry distinct messages so they stay
        // distinct oids.
        const ctx = await buildSeededContext();
        const treeId = await emptyTree(ctx);
        const a = await commitWith(ctx, treeId, 100, []);
        const sameTs = { ...AUTHOR, timestamp: 200 };
        const b = await createCommit(ctx, {
          tree: treeId,
          parents: [a],
          author: sameTs,
          committer: sameTs,
          message: 'branch-b',
        });
        const c = await createCommit(ctx, {
          tree: treeId,
          parents: [a],
          author: sameTs,
          committer: sameTs,
          message: 'branch-c',
        });

        // Act
        const result = await mergeBase(ctx, [b, c]);

        // Assert
        expect(result).toEqual([a]);
      });
    });
  });

  describe('Given three branches off a shared root', () => {
    describe('When mergeBase([b, c, d], { octopus: true })', () => {
      it('Then returns the shared root', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const treeId = await emptyTree(ctx);
        const root = await commitWith(ctx, treeId, 1, []);
        const b = await commitWith(ctx, treeId, 2, [root]);
        const c = await commitWith(ctx, treeId, 3, [root]);
        const d = await commitWith(ctx, treeId, 4, [root]);

        // Act
        const result = await mergeBase(ctx, [b, c, d], { octopus: true });

        // Assert
        expect(result).toEqual([root]);
      });
    });
  });

  describe('Given a single commit under octopus', () => {
    describe('When mergeBase([c], { octopus: true })', () => {
      it('Then returns [c]', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const [c0] = await buildLinear(ctx, 1);

        // Act
        const result = await mergeBase(ctx, [c0!], { octopus: true });

        // Assert
        expect(result).toEqual([c0]);
      });
    });
  });

  describe('Given two commits of a criss-cross under octopus', () => {
    describe('When mergeBase([D, E], { octopus: true, all: true })', () => {
      it('Then equals the two-commit --all list [C, B]', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { b, c, d, e } = await buildCrissCross(ctx);
        const expected = [c, b];

        // Act
        const result = await mergeBase(ctx, [d, e], { octopus: true, all: true });

        // Assert
        expect(result).toEqual(expected);
      });
    });

    describe('When mergeBase([D, E], { octopus: true }) (default truncates)', () => {
      it('Then returns the newest single base', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { c, d, e } = await buildCrissCross(ctx);

        // Act
        const result = await mergeBase(ctx, [d, e], { octopus: true });

        // Assert
        expect(result).toEqual([c]);
      });
    });
  });

  describe('Given unrelated commits under octopus', () => {
    describe('When mergeBase([x, y], { octopus: true })', () => {
      it('Then returns []', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const treeId = await emptyTree(ctx);
        const x = await commitWith(ctx, treeId, 1, []);
        const y = await commitWith(ctx, treeId, 2, []);

        // Act
        const result = await mergeBase(ctx, [x, y], { octopus: true });

        // Assert
        expect(result).toEqual([]);
      });
    });
  });

  describe('Given an octopus fold that accumulates a redundant ancestor', () => {
    describe('When mergeBase([X, E, Q], { octopus: true, all: true })', () => {
      it('Then drops the root ancestor and keeps only the lower base Q', async () => {
        // Arrange — X and E criss-cross over {B, C}; folding against C makes the
        // accumulator hold {root, C}, where root is an ancestor of C. The final
        // reduce must drop root and keep C.
        const ctx = await buildSeededContext();
        const { a, c, d, e } = await buildCrissCross(ctx);

        // Act
        const result = await mergeBase(ctx, [d, e, c], { octopus: true, all: true });

        // Assert
        expect(result).toEqual([c]);
        expect(result).not.toContain(a);
      });
    });
  });

  describe('Given a shallow boundary compared directly against the tip', () => {
    describe('When mergeBase runs', () => {
      it('Then the boundary itself is the base — proving it is an ancestor of the tip', async () => {
        // Arrange — linear chain root ← boundary ← tip.
        const ctx = await buildSeededContext();
        const chain = await buildLinear(ctx, 3);
        const root = chain[0]!;
        const boundary = chain[1]!;
        const tip = chain[2]!;
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/shallow`, `${boundary}\n`);

        // Act
        const result = await mergeBase(ctx, [tip, boundary]);

        // Assert
        expect(result).toEqual([boundary]);
        expect(result).not.toContain(root);
      });
    });
  });

  describe('Given a shallow boundary whose true parent was never fetched into the store', () => {
    describe('When mergeBase compares the tip against the boundary', () => {
      it('Then resolves without ever reading the absent grandparent', async () => {
        // Arrange — the boundary's raw parent oid names an object that is never
        // written, simulating a shallow clone's cut history; a walk that failed
        // to mask the boundary would try to read it and throw.
        const ctx = await buildSeededContext();
        const treeId = await emptyTree(ctx);
        const missingParent = 'a'.repeat(40) as ObjectId;
        const boundary = await commitWith(ctx, treeId, 1, [missingParent]);
        const tip = await commitWith(ctx, treeId, 2, [boundary]);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/shallow`, `${boundary}\n`);

        // Act
        const result = await mergeBase(ctx, [tip, boundary]);

        // Assert
        expect(result).toEqual([boundary]);
      });
    });
  });

  describe('Given a commit-graph covering every commit in a criss-cross reduction', () => {
    describe('When mergeBase({ all: true }) runs', () => {
      it('Then it reads from the store only the two arguments, to type them', async () => {
        // Arrange
        const base = await buildSeededContext();
        const { a, b, c, d, e } = await buildCrissCross(base);
        await writeCommitGraph(base, [await asCommits(base, [a, b, c, d, e])]);
        // The fixture's own asCommits reads (to build the graph model) warm
        // the object cache; clear it so the assertion below reflects the
        // graph path, not leftover fixture-setup reads.
        base.deltaCache.clear();
        const { ctx, calls } = instrumentedContext(base);

        // Act
        const result = await mergeBase(ctx, [d, e], { all: true });

        // Assert
        expect(result).toEqual([c, b]);
        expect(objectStoreReadPaths(calls())).toEqual(
          [d, e].map((id) => `${ctx.layout.gitDir}/objects/${id.slice(0, 2)}/${id.slice(2)}`),
        );
      });
    });
  });

  describe('Given no commit-graph exists', () => {
    describe('When mergeBase({ all: true }) reduces a criss-cross', () => {
      it('Then the reduced set is unchanged and every read still hits the object store', async () => {
        // Arrange — regression guard for the migration to readCommitMeta: the
        // no-graph fallback path must still resolve every commit.
        const base = await buildSeededContext();
        const { a, b, c, d, e } = await buildCrissCross(base);
        const { ctx, calls } = instrumentedContext(base);

        // Act
        const result = await mergeBase(ctx, [d, e], { all: true });

        // Assert
        expect(result).toEqual([c, b]);
        expect(result).not.toContain(a);
        expect(objectStoreReadPaths(calls()).length).toBeGreaterThan(0);
      });
    });
  });

  describe('Given a diamond whose shared root carries a much lower generation than its children', () => {
    describe('When mergeBase([b, c]) runs', () => {
      it('Then the main discovery paint still finds the low-generation root (it never breaks)', async () => {
        // Arrange — mergeBasesMany's own paint always passes minGeneration 0,
        // so a root whose generation is far below its children must still be
        // discovered rather than pruned by an early break.
        const base = await buildSeededContext();
        const treeId = await emptyTree(base);
        const root = await commitWith(base, treeId, 1, []);
        const b = await commitWith(base, treeId, 1_000, [root]);
        const c = await commitWith(base, treeId, 1_001, [root]);
        await writeCommitGraph(base, [await asCommits(base, [root, b, c])]);

        // Act
        const result = await mergeBase(base, [b, c]);

        // Assert
        expect(result).toEqual([root]);
      });
    });
  });

  describe('Given two disjoint candidate chains whose reduction boundary is graph-covered', () => {
    describe('When mergeBase({ all: true }) reduces the two non-redundant candidates', () => {
      it('Then removeRedundant breaks at the minimum generation and never consults past it', async () => {
        // Arrange — P and Q are fully disjoint linear chains; D and E both
        // merge their tips directly, so p2 and q2 are both non-redundant
        // merge bases with no common ancestor between them. The graph covers
        // EVERY commit, so the oracle is which commits the walk consults, not
        // where the bytes come from: the reduction floor is the candidate-set
        // minimum generation (300), so q1 (250) trips the break and the two
        // roots are never reached.
        const ctx = await buildSeededContext();
        const treeId = await emptyTree(ctx);
        const p0 = await commitWith(ctx, treeId, 100, []);
        const p1 = await commitWith(ctx, treeId, 200, [p0]);
        const p2 = await commitWith(ctx, treeId, 300, [p1]);
        const q0 = await commitWith(ctx, treeId, 150, []);
        const q1 = await commitWith(ctx, treeId, 250, [q0]);
        const q2 = await commitWith(ctx, treeId, 350, [q1]);
        const d = await commitWith(ctx, treeId, 1000, [p2, q2]);
        const e = await commitWith(ctx, treeId, 1001, [q2, p2]);
        await writeCommitGraph(ctx, [await asCommits(ctx, [p0, p1, p2, q0, q1, q2, d, e])]);
        const consult = vi.spyOn(readCommitMetaModule, 'readCommitMeta');

        // Act
        const result = await mergeBase(ctx, [d, e], { all: true });

        // Assert
        expect(result).toEqual([p2, q2].sort());
        expect(consultedIds(consult)).toEqual(new Set([d, e, p1, p2, q1, q2]));
      });
    });
  });

  describe('Given an octopus accumulator holding an ancestor far below the other candidate', () => {
    describe('When mergeBase({ octopus: true, all: true }) reduces it under a full graph', () => {
      it('Then the reduction floor is the LOWEST candidate generation, so the ancestor is dropped', async () => {
        // Arrange — a←m←c and a←b, so folding [d, e, c] leaves the
        // accumulator {a, c} with a (generation 100) an ancestor of c
        // (generation 300). Only a floor taken as the MINIMUM of the two lets
        // the reduction walk descend from c to a and mark it redundant; a
        // floor of 300 would break at m and keep the ancestor.
        const ctx = await buildSeededContext();
        const treeId = await emptyTree(ctx);
        const a = await commitWith(ctx, treeId, 100, []);
        const m = await commitWith(ctx, treeId, 200, [a]);
        const c = await commitWith(ctx, treeId, 300, [m]);
        const b = await commitWith(ctx, treeId, 400, [a]);
        const d = await commitWith(ctx, treeId, 500, [b, c]);
        const e = await commitWith(ctx, treeId, 600, [c, b]);
        await writeCommitGraph(ctx, [await asCommits(ctx, [a, m, c, b, d, e])]);

        // Act
        const result = await mergeBase(ctx, [d, e, c], { octopus: true, all: true });

        // Assert
        expect(result).toEqual([c]);
      });
    });
  });

  describe('Given a criss-cross whose older base outranks the newer one by generation', () => {
    // R@100 ← P@1000 ← B1@100 and R ← B2@500, merged both ways. B1's corrected
    // commit date is 1001 (it inherits P's), so a graph pops B1 first while a
    // bare date walk pops B2 first — measured against git 2.55.0, which answers
    // B2 with no commit-graph and B1 once `git commit-graph write --reachable`
    // has run.
    const buildGenerationSkewedCrissCross = async (
      ctx: Context,
    ): Promise<{ b1: ObjectId; b2: ObjectId; d: ObjectId; e: ObjectId; all: ObjectId[] }> => {
      const treeId = await emptyTree(ctx);
      const r = await commitWith(ctx, treeId, 100, []);
      const p = await commitWith(ctx, treeId, 1000, [r]);
      const b1 = await commitNamed(ctx, treeId, 100, [p], 'b1');
      const b2 = await commitNamed(ctx, treeId, 500, [r], 'b2');
      const d = await commitNamed(ctx, treeId, 2000, [b1, b2], 'd');
      const e = await commitNamed(ctx, treeId, 2000, [b2, b1], 'e');
      return { b1, b2, d, e, all: [r, p, b1, b2, d, e] };
    };

    describe('When mergeBase([D, E]) runs with no commit-graph', () => {
      it('Then the date-ordered walk pops the newer-dated base B2 first', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { b2, d, e } = await buildGenerationSkewedCrissCross(ctx);

        // Act
        const result = await mergeBase(ctx, [d, e]);

        // Assert
        expect(result).toEqual([b2]);
      });
    });

    describe('When mergeBase([D, E]) runs with a commit-graph covering every commit', () => {
      it('Then the generation-ordered walk stops at the FIRST base it pops, B1', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { b1, b2, d, e, all } = await buildGenerationSkewedCrissCross(ctx);
        await writeCommitGraph(ctx, [await asCommits(ctx, all)]);

        // Act
        const single = await mergeBase(ctx, [d, e]);
        const every = await mergeBase(ctx, [d, e], { all: true });

        // Assert
        expect(single).toEqual([b1]);
        expect(every).toEqual([b2, b1]);
      });
    });
  });

  describe('Given three same-second commits where only one is common to both tips', () => {
    // X, Y and W all share one committer second; A merges [X, Y] and Z merges
    // [W, Y], so {X, Y} are both bases. git orders the RESULT list by the order
    // the walk POPS bases, and Y pops before X — measured against git 2.55.0,
    // which answers Y with and without a commit-graph.
    const buildSameSecondSplit = async (
      ctx: Context,
    ): Promise<{ x: ObjectId; y: ObjectId; a: ObjectId; z: ObjectId; all: ObjectId[] }> => {
      const treeId = await emptyTree(ctx);
      const x = await commitNamed(ctx, treeId, 1000, [], 'x');
      const y = await commitNamed(ctx, treeId, 1000, [], 'y');
      const w = await commitNamed(ctx, treeId, 1000, [x], 'w');
      const a = await commitNamed(ctx, treeId, 1001, [x, y], 'a');
      const z = await commitNamed(ctx, treeId, 1001, [w, y], 'z');
      return { x, y, a, z, all: [x, y, w, a, z] };
    };

    describe('When mergeBase([A, Z]) runs with no commit-graph', () => {
      it('Then the base popped first wins, not the one discovered first', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { x, y, a, z } = await buildSameSecondSplit(ctx);

        // Act
        const result = await mergeBase(ctx, [a, z]);

        // Assert
        expect(result).toEqual([y]);
        expect(result).not.toContain(x);
      });
    });

    describe('When mergeBase([A, Z]) runs with a commit-graph covering every commit', () => {
      it('Then the same base wins, and { all: true } still reports both', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { x, y, a, z, all } = await buildSameSecondSplit(ctx);
        await writeCommitGraph(ctx, [await asCommits(ctx, all)]);

        // Act
        const single = await mergeBase(ctx, [a, z]);
        const every = await mergeBase(ctx, [a, z], { all: true });

        // Assert
        expect(single).toEqual([y]);
        expect(every).toEqual([y, x]);
      });
    });
  });

  describe('Given a criss-cross whose two bases share both generation and committer second', () => {
    // The only thing left to separate B and C is the order the walk queued
    // them, which follows the merge's own parent order — measured against git
    // 2.55.0: `merge-base d e` is c and `merge-base e d` is b, with and
    // without a commit-graph.
    const buildParentOrderTie = async (
      ctx: Context,
    ): Promise<{ b: ObjectId; c: ObjectId; d: ObjectId; e: ObjectId; all: ObjectId[] }> => {
      const treeId = await emptyTree(ctx);
      const a = await commitWith(ctx, treeId, 500, []);
      const b = await commitNamed(ctx, treeId, 1000, [a], 'b');
      const c = await commitNamed(ctx, treeId, 1000, [a], 'c');
      const d = await commitNamed(ctx, treeId, 2000, [c, b], 'd');
      const e = await commitNamed(ctx, treeId, 2000, [b, c], 'e');
      return { b, c, d, e, all: [a, b, c, d, e] };
    };

    describe('When mergeBase runs in both argument orders with no commit-graph', () => {
      it('Then each order answers with its own first-queued parent', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { b, c, d, e } = await buildParentOrderTie(ctx);

        // Act
        const forward = await mergeBase(ctx, [d, e]);
        const reversed = await mergeBase(ctx, [e, d]);

        // Assert
        expect(forward).toEqual([c]);
        expect(reversed).toEqual([b]);
      });
    });

    describe('When mergeBase runs in both argument orders with a full commit-graph', () => {
      it('Then the generation tie falls through to the same discovery order', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { b, c, d, e, all } = await buildParentOrderTie(ctx);
        await writeCommitGraph(ctx, [await asCommits(ctx, all)]);

        // Act
        const forward = await mergeBase(ctx, [d, e]);
        const reversed = await mergeBase(ctx, [e, d]);

        // Assert
        expect(forward).toEqual([c]);
        expect(reversed).toEqual([b]);
      });
    });
  });

  describe('Given a linear no-graph history where the tip and one ancestor are compared', () => {
    describe('When mergeBase([X, Y]) runs', () => {
      it('Then the newest-first walk stops at the base and never consults below it', async () => {
        // Arrange — W←Z←Y←M←X, dated 600..1000. Y is an ancestor of X, so Y is
        // the base; the walk pops newest-first, reaches Y, marks Z stale and
        // stops, so W is never consulted. Popping oldest-first instead would
        // descend straight past Z into W.
        const ctx = await buildSeededContext();
        const treeId = await emptyTree(ctx);
        const w = await commitWith(ctx, treeId, 600, []);
        const z = await commitWith(ctx, treeId, 700, [w]);
        const y = await commitWith(ctx, treeId, 800, [z]);
        const m = await commitWith(ctx, treeId, 900, [y]);
        const x = await commitWith(ctx, treeId, 1000, [m]);
        const consult = vi.spyOn(readCommitMetaModule, 'readCommitMeta');

        // Act
        const result = await mergeBase(ctx, [x, y]);

        // Assert
        expect(result).toEqual([y]);
        expect(consultedIds(consult)).toEqual(new Set([x, m, y, z]));
      });
    });
  });

  describe('Given a redundant base with a newer committer date than the base that dominates it', () => {
    // C0@400 <- C@300 <- X@150 <- R@200, plus an independent root K@250; d and e
    // both merge [R, C] (opposite parent order). C is an ancestor of R, so the
    // reduced base is R alone — but C's committer date (300) is newer than R's
    // (200), so a date-ordered discovery walk records C first and only the
    // reduction drops it. C0 is dated (400) NEWER than every commit above it, so
    // a date-ordered REDUCTION walk would pop C0 (topological level 1, below the
    // generation floor) right after C and stop before X hands C the second mark —
    // which pins `byGenerationThenDate` on the reduction under a topological-level
    // graph. Measured against git 2.56.0: no graph -> `merge-base` R, `--all` R;
    // a `generationVersion=1` graph -> R, R; a full (GDA2) graph -> R, R.
    const buildSkewedRedundantBase = async (
      ctx: Context,
    ): Promise<{ c: ObjectId; r: ObjectId; d: ObjectId; e: ObjectId; all: ObjectId[] }> => {
      const treeId = await emptyTree(ctx);
      const c0 = await commitNamed(ctx, treeId, 400, [], 'c0');
      const c = await commitNamed(ctx, treeId, 300, [c0], 'c');
      const x = await commitNamed(ctx, treeId, 150, [c], 'x');
      const r = await commitNamed(ctx, treeId, 200, [x], 'r');
      const k = await commitNamed(ctx, treeId, 250, [], 'k');
      const d = await commitNamed(ctx, treeId, 2000, [r, c], 'd');
      const e = await commitNamed(ctx, treeId, 2000, [c, r], 'e');
      return { c, r, d, e, all: [c0, c, x, r, k, d, e] };
    };

    describe('When the history carries no commit-graph', () => {
      it('Then the reduction still drops the redundant base — plain and all answer R', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { r, d, e } = await buildSkewedRedundantBase(ctx);

        // Act
        const plain = await mergeBase(ctx, [d, e]);
        const every = await mergeBase(ctx, [d, e], { all: true });

        // Assert
        expect(plain).toEqual([r]);
        expect(every).toEqual([r]);
      });
    });

    describe('When a generationVersion=1 graph orders the discovery walk by topological level', () => {
      it('Then plain and all both answer R, as git does', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { r, d, e, all } = await buildSkewedRedundantBase(ctx);
        await writeCommitGraph(ctx, [await asCommits(ctx, all)]);
        const topoLevels = vi
          .spyOn(readCommitGraphModule, 'correctedCommitDatesEnabled')
          .mockResolvedValue(false);

        // Act
        const plain = await mergeBase(ctx, [d, e]);
        const every = await mergeBase(ctx, [d, e], { all: true });

        // Assert
        expect(plain).toEqual([r]);
        expect(every).toEqual([r]);
        topoLevels.mockRestore();
      });
    });

    describe('When a full commit-graph serves corrected commit dates', () => {
      it('Then the generation walk reaches R first — plain and all answer R', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { r, d, e, all } = await buildSkewedRedundantBase(ctx);
        await writeCommitGraph(ctx, [await asCommits(ctx, all)]);

        // Act
        const plain = await mergeBase(ctx, [d, e]);
        const every = await mergeBase(ctx, [d, e], { all: true });

        // Assert
        expect(plain).toEqual([r]);
        expect(every).toEqual([r]);
      });
    });
  });

  describe('Given two bases whose generation order and committer-date order disagree', () => {
    // KP@999 ← Q@10 gives Q a corrected commit date of 1000, above the
    // independent root P@900 — so the generation walk pops Q first while the
    // date-sorted base list still leads with P. Measured against git 2.55.0
    // under `git commit-graph write --reachable`: `merge-base d e` is Q but
    // `merge-base --octopus d e` is P.
    const buildGenerationVersusDate = async (
      ctx: Context,
    ): Promise<{ p: ObjectId; q: ObjectId; d: ObjectId; e: ObjectId; all: ObjectId[] }> => {
      const treeId = await emptyTree(ctx);
      const kp = await commitWith(ctx, treeId, 999, []);
      const q = await commitNamed(ctx, treeId, 10, [kp], 'q');
      const p = await commitNamed(ctx, treeId, 900, [], 'p');
      const d = await commitNamed(ctx, treeId, 2000, [p, q], 'd');
      const e = await commitNamed(ctx, treeId, 2000, [q, p], 'e');
      return { p, q, d, e, all: [kp, q, p, d, e] };
    };

    describe('When mergeBase runs plain and under octopus with a full commit-graph', () => {
      it('Then plain answers the first base POPPED and octopus the first base by DATE', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { p, q, d, e, all } = await buildGenerationVersusDate(ctx);
        await writeCommitGraph(ctx, [await asCommits(ctx, all)]);

        // Act
        const plain = await mergeBase(ctx, [d, e]);
        const octopus = await mergeBase(ctx, [d, e], { octopus: true });
        const every = await mergeBase(ctx, [d, e], { all: true });

        // Assert
        expect(plain).toEqual([q]);
        expect(octopus).toEqual([p]);
        expect(every).toEqual([p, q]);
      });
    });

    describe('When the graph covers every commit but serves topological levels', () => {
      it('Then the discovery walk still orders by generation and pops Q first', async () => {
        // Arrange — one `commitGraph.generationVersion=1` layer anywhere in a
        // chain demotes the whole chain to topological levels; git 2.56 keeps
        // the generation comparator regardless. The graph serves Q the
        // generation (1000) that outranks P's (900), so Q pops first.
        const ctx = await buildSeededContext();
        const { p, q, d, e, all } = await buildGenerationVersusDate(ctx);
        await writeCommitGraph(ctx, [await asCommits(ctx, all)]);
        const topoLevels = vi
          .spyOn(readCommitGraphModule, 'correctedCommitDatesEnabled')
          .mockResolvedValue(false);

        // Act
        const plain = await mergeBase(ctx, [d, e]);
        const every = await mergeBase(ctx, [d, e], { all: true });

        // Assert
        expect(plain).toEqual([q]);
        expect(every).toEqual([p, q]);
        topoLevels.mockRestore();
      });
    });

    describe('When the same history carries no commit-graph', () => {
      it('Then both plain and octopus answer the newest-dated base P', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { p, d, e } = await buildGenerationVersusDate(ctx);

        // Act
        const plain = await mergeBase(ctx, [d, e]);
        const octopus = await mergeBase(ctx, [d, e], { octopus: true });

        // Assert
        expect(plain).toEqual([p]);
        expect(octopus).toEqual([p]);
      });
    });
  });

  describe('Given a short side that the walk exhausts while the other side still has ancestry', () => {
    describe('When mergeBase runs over a graph serving corrected commit dates', () => {
      it('Then it stops without popping the remaining one-sided entries', async () => {
        // Arrange — the lone P1 root outranks every P2 commit by generation, so
        // it pops first and leaves P1 with nothing queued; git then quits
        // before popping t3, so t2 is never read.
        const ctx = await buildSeededContext();
        const treeId = await emptyTree(ctx);
        const s1 = await commitNamed(ctx, treeId, 5000, [], 's1');
        const t0 = await commitNamed(ctx, treeId, 5, [], 't0');
        const t1 = await commitNamed(ctx, treeId, 10, [t0], 't1');
        const t2 = await commitNamed(ctx, treeId, 20, [t1], 't2');
        const t3 = await commitNamed(ctx, treeId, 30, [t2], 't3');
        await writeCommitGraph(ctx, [await asCommits(ctx, [s1, t0, t1, t2, t3])]);
        const consult = vi.spyOn(readCommitMetaModule, 'readCommitMeta');

        // Act
        const sut = mergeBase;
        const result = await sut(ctx, [s1, t3]);

        // Assert
        expect(result).toEqual([]);
        expect(consultedIds(consult)).toEqual(new Set([s1, t3]));
      });
    });
  });

  describe('Given a short PARENT2 side that the walk exhausts while the PARENT1 side still has ancestry', () => {
    describe('When mergeBase runs over a graph serving corrected commit dates', () => {
      it('Then it stops without popping the remaining one-sided entries', async () => {
        // Arrange — the lone P2 root outranks every P1 commit by generation, so
        // it pops first and leaves P2 with nothing queued; git then quits
        // before popping t3, so t2 is never read.
        const ctx = await buildSeededContext();
        const treeId = await emptyTree(ctx);
        const s1 = await commitNamed(ctx, treeId, 5000, [], 's1');
        const t0 = await commitNamed(ctx, treeId, 5, [], 't0');
        const t1 = await commitNamed(ctx, treeId, 10, [t0], 't1');
        const t2 = await commitNamed(ctx, treeId, 20, [t1], 't2');
        const t3 = await commitNamed(ctx, treeId, 30, [t2], 't3');
        await writeCommitGraph(ctx, [await asCommits(ctx, [s1, t0, t1, t2, t3])]);
        const consult = vi.spyOn(readCommitMetaModule, 'readCommitMeta');

        // Act
        const sut = mergeBase;
        const result = await sut(ctx, [t3, s1]);

        // Assert
        expect(result).toEqual([]);
        expect(consultedIds(consult)).toEqual(new Set([s1, t3]));
      });
    });
  });

  describe('Given a skewed-date ancestor of the true base, both outside a graph serving corrected commit dates', () => {
    describe('When mergeBase runs', () => {
      it('Then the walk does not stop at the first base it pops and the true base is answered', async () => {
        // Arrange — r is also a direct parent of both tips and dated newer than
        // its child m, so it pops first; outside the graph its generation is
        // the ceiling itself, which never ends a single-result walk.
        const ctx = await buildSeededContext();
        const treeId = await emptyTree(ctx);
        const g = await commitNamed(ctx, treeId, 50, [], 'g');
        await writeCommitGraph(ctx, [await asCommits(ctx, [g])]);
        const r = await commitNamed(ctx, treeId, 300, [g], 'r');
        const m = await commitNamed(ctx, treeId, 100, [r], 'm');
        const a = await commitNamed(ctx, treeId, 400, [m, r], 'a');
        const b = await commitNamed(ctx, treeId, 500, [m, r], 'b');

        // Act
        const sut = mergeBase;
        const result = await sut(ctx, [a, b]);

        // Assert
        expect(result).toEqual([m]);
      });
    });
  });

  describe('Given a base whose own parents are the only entries left in the queue', () => {
    describe('When mergeBase({ all: true }) runs over a graph', () => {
      it('Then it stops once both sides are empty and never reads past the stale parents', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const treeId = await emptyTree(ctx);
        const g = await commitNamed(ctx, treeId, 10, [], 'g');
        const f = await commitNamed(ctx, treeId, 20, [g], 'f');
        const m = await commitNamed(ctx, treeId, 30, [f], 'm');
        const x = await commitNamed(ctx, treeId, 40, [m], 'x');
        const y = await commitNamed(ctx, treeId, 50, [m], 'y');
        await writeCommitGraph(ctx, [await asCommits(ctx, [g, f, m, x, y])]);
        const consult = vi.spyOn(readCommitMetaModule, 'readCommitMeta');

        // Act
        const sut = mergeBase;
        const result = await sut(ctx, [x, y], { all: true });

        // Assert
        expect(result).toEqual([m]);
        expect(consultedIds(consult)).toEqual(new Set([x, y, m, f]));
      });
    });
  });

  describe('Given a queued entry reached first from one side and then from the other', () => {
    describe('When mergeBase runs over a graph serving corrected commit dates', () => {
      it('Then the re-marked entry counts as a candidate and is popped as the base', async () => {
        // Arrange — m is queued PARENT1-only by `a`, then re-marked PARENT2 by
        // `b` while still queued; judged on its stale PARENT1 bucket the walk
        // would see one side exhausted and quit before popping it.
        const ctx = await buildSeededContext();
        const treeId = await emptyTree(ctx);
        const m = await commitNamed(ctx, treeId, 10, [], 'm');
        const a = await commitNamed(ctx, treeId, 30, [m], 'a');
        const b = await commitNamed(ctx, treeId, 20, [m], 'b');
        await writeCommitGraph(ctx, [await asCommits(ctx, [m, a, b])]);

        // Act
        const sut = mergeBase;
        const result = await sut(ctx, [a, b]);

        // Assert
        expect(result).toEqual([m]);
      });
    });
  });

  describe('Given two bases where the one popped first sits above the topological-level ceiling', () => {
    // KP@1.2e9 <- Q@10 corrects Q to a generation above GENERATION_NUMBER_V1_MAX,
    // so it pops before the independent root P@1.1e9; d and e merge both.
    const buildAboveCeiling = async (
      ctx: Context,
    ): Promise<{ p: ObjectId; q: ObjectId; d: ObjectId; e: ObjectId }> => {
      const treeId = await emptyTree(ctx);
      const kp = await commitNamed(ctx, treeId, 1_200_000_000, [], 'kp');
      const q = await commitNamed(ctx, treeId, 10, [kp], 'q');
      const p = await commitNamed(ctx, treeId, 1_100_000_000, [], 'p');
      const d = await commitNamed(ctx, treeId, 1_300_000_000, [p, q], 'd');
      const e = await commitNamed(ctx, treeId, 1_300_000_000, [q, p], 'e');
      await writeCommitGraph(ctx, [await asCommits(ctx, [kp, q, p, d, e])]);
      return { p, q, d, e };
    };

    describe('When the chain serves topological levels', () => {
      it('Then the single-result walk goes on past Q and the newest-dated base P wins', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { p, d, e } = await buildAboveCeiling(ctx);
        const topoLevels = vi
          .spyOn(readCommitGraphModule, 'correctedCommitDatesEnabled')
          .mockResolvedValue(false);

        // Act
        const sut = mergeBase;
        const result = await sut(ctx, [d, e]);

        // Assert
        expect(result).toEqual([p]);
        topoLevels.mockRestore();
      });
    });

    describe('When the chain serves corrected commit dates', () => {
      it('Then the single-result walk stops at Q, a finite generation', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { q, d, e } = await buildAboveCeiling(ctx);

        // Act
        const sut = mergeBase;
        const result = await sut(ctx, [d, e]);

        // Assert
        expect(result).toEqual([q]);
      });
    });
  });
});

describe('mergeBase cancellation on the graph path', () => {
  describe('Given a commit-graph covering the history, When a signal aborts after the first commit is read', () => {
    it('Then the paint stops at its next per-commit checkpoint instead of completing from the graph', async () => {
      // Arrange — with a graph the paint reads no object bytes, so makeReadCommit's
      // own signal check is the only cancellation point; the abort lands as the
      // first commit's metadata resolves, and the second read must refuse.
      const ctx = await buildSeededContext();
      const { a, b, c, d, e } = await buildCrissCross(ctx);
      await writeCommitGraph(ctx, [await asCommits(ctx, [a, b, c, d, e])]);
      const controller = new AbortController();
      const original = readCommitMetaModule.readCommitMeta;
      const metaSpy = vi
        .spyOn(readCommitMetaModule, 'readCommitMeta')
        .mockImplementation(async (innerCtx, id) => {
          const meta = await original(innerCtx, id);
          controller.abort();
          return meta;
        });
      const sut = mergeBase;

      // Act
      let caught: unknown;
      try {
        await sut({ ...ctx, signal: controller.signal }, [d, e]);
        expect.unreachable();
      } catch (error) {
        caught = error;
      }

      // Assert
      expect((caught as TsgitError).data.code).toBe('OPERATION_ABORTED');
      expect(metaSpy).toHaveBeenCalledTimes(1);
      metaSpy.mockRestore();
    });
  });
});

describe('inMergeBases read memoisation', () => {
  describe('Given a criss-cross whose ends the paint marks after they were already read', () => {
    describe('When inMergeBases measures one end against the other', () => {
      it('Then every commit it consults is read exactly once', async () => {
        // Arrange — both ends are read for their generations before `paint`
        // marks them, so the memo is what keeps those second lookups off the
        // object store; `consultedIds` reports a set and cannot see a repeat.
        const ctx = await buildSeededContext();
        const { d, e } = await buildCrissCross(ctx);
        const consult = vi.spyOn(readCommitMetaModule, 'readCommitMeta');
        const sut = inMergeBases;

        // Act
        await sut(ctx, d, e);

        // Assert
        const consulted = consult.mock.calls.map(([, id]) => id);
        expect(consulted.length).toBeGreaterThan(0);
        expect(consulted).toHaveLength(new Set(consulted).size);
      });
    });
  });
});

describe('inMergeBases on a read refusal that is not a missing object', () => {
  describe('Given a metadata read that refuses for a reason other than absence', () => {
    describe('When inMergeBases measures one commit against another', () => {
      it('Then the refusal reaches the caller instead of reading as a truncated history', async () => {
        // Arrange — only an absent object stands in for Git's
        // `ignore_missing_commits`; every other refusal has to surface.
        const ctx = await buildSeededContext();
        const chain = await buildLinear(ctx, 3);
        vi.spyOn(readCommitMetaModule, 'readCommitMeta').mockRejectedValue(
          new TsgitError({ code: 'INVALID_OBJECT_HEADER', reason: 'bad header' }),
        );
        const sut = inMergeBases;

        // Act
        let caught: unknown;
        try {
          await sut(ctx, chain[0] as ObjectId, chain[2] as ObjectId);
          expect.unreachable();
        } catch (error) {
          caught = error;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({
          code: 'INVALID_OBJECT_HEADER',
          reason: 'bad header',
        });
      });
    });
  });
});

/** A commit over `tree` with `parents`, written as given — no typing gate. */
const writeRawCommit = (
  ctx: Context,
  tree: ObjectId,
  parents: ReadonlyArray<ObjectId>,
  message: string,
): Promise<ObjectId> => {
  const commit: Commit = {
    type: 'commit',
    id: '' as ObjectId,
    data: { tree, parents, author: AUTHOR, committer: AUTHOR, message, extraHeaders: [] },
  };
  return writeObject(ctx, commit);
};

describe('inMergeBases without a caller table', () => {
  describe('Given a reference naming the commit end as its tree', () => {
    describe('When inMergeBases measures the commit end against it', () => {
      it("Then typing the ends conflicts on the reference's tree and answers false after git's lines", async () => {
        // Arrange
        const base = await buildSeededContext();
        const logged: string[] = [];
        const ctx = { ...base, logger: { error: (line: string) => logged.push(line) } };
        const commit = await writeRawCommit(ctx, await emptyTree(ctx), [], 'commit');
        const reference = await writeRawCommit(ctx, commit, [commit], 'reference');
        const sut = inMergeBases;

        // Act
        const result = await sut(ctx, commit, reference);

        // Assert
        expect({ result, logged }).toEqual({
          result: false,
          logged: [
            `object ${commit} is a commit, not a tree`,
            `bad tree pointer ${commit} in commit ${reference}`,
          ],
        });
      });
    });
  });

  describe("Given a reference whose parent names the reference's own tree as its parent", () => {
    describe('When inMergeBases measures an unrelated commit against it', () => {
      it("Then the ends' pointers are typed first, so that parent fails to parse on its bad parent", async () => {
        // Arrange
        const base = await buildSeededContext();
        const logged: string[] = [];
        const ctx = { ...base, logger: { error: (line: string) => logged.push(line) } };
        const tree = await emptyTree(ctx);
        const blob = await writeObject(ctx, {
          type: 'blob',
          content: new TextEncoder().encode('b'),
          id: '' as ObjectId,
        });
        const otherTree = await writeTree(ctx, [treeEntry('100644' as FileMode, 'b', blob)]);
        const parent = await writeRawCommit(ctx, otherTree, [tree], 'parent');
        const reference = await writeRawCommit(ctx, tree, [parent], 'reference');
        const unrelated = await writeRawCommit(ctx, otherTree, [], 'unrelated');
        const sut = inMergeBases;

        // Act
        let caught: unknown;
        try {
          await sut(ctx, unrelated, reference);
        } catch (error) {
          caught = error;
        }

        // Assert
        expect({ data: (caught as TsgitError).data, logged }).toEqual({
          data: { code: 'COMMIT_PARSE_FAILED', id: parent },
          logged: [
            `object ${tree} is a tree, not a commit`,
            `bad parent ${tree} in commit ${parent}`,
          ],
        });
      });
    });
  });
});

describe('reduceHeads', () => {
  describe('Given a diamond a <- b, c <- d', () => {
    describe('When reducing heads that repeat and reach one another', () => {
      it('Then the independent tips remain, deduped in the order given', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { a, b, c } = await buildDiamond(ctx);
        const sut = reduceHeads;

        // Act
        const result = await sut(ctx, [c, a, c, b]);

        // Assert
        expect(result).toEqual([c, b]);
      });
    });

    describe('When reducing a head and its descendant', () => {
      it('Then only the descendant remains', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { a, d } = await buildDiamond(ctx);
        const sut = reduceHeads;

        // Act
        const result = await sut(ctx, [a, d]);

        // Assert
        expect(result).toEqual([d]);
      });
    });
  });
});

/** Drops `id`'s loose object so a walk reaching it reads an absent commit. */
const removeLooseObject = (ctx: Context, id: ObjectId): Promise<void> =>
  ctx.fs.rmRecursive(`${ctx.layout.gitDir}/objects/${computeLooseObjectPath(id)}`);

const consultedList = (
  spy: MockInstance<typeof readCommitMetaModule.readCommitMeta>,
): ReadonlyArray<ObjectId> => spy.mock.calls.map(([, id]) => id);

describe('mergeBase read memoisation', () => {
  describe('Given a criss-cross whose bases are read again by the date sort and the reduction', () => {
    describe('When mergeBase asks for every base', () => {
      it('Then every commit it consults is read exactly once', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const { d, e } = await buildCrissCross(ctx);
        const consult = vi.spyOn(readCommitMetaModule, 'readCommitMeta');
        const sut = mergeBase;

        // Act
        await sut(ctx, [d, e], { all: true });

        // Assert
        const consulted = consultedList(consult);
        expect(consulted.length).toBeGreaterThan(0);
        expect(consulted).toHaveLength(new Set(consulted).size);
      });
    });
  });
});

describe('merge-base log context', () => {
  const gapHistory = async (base: Context) => {
    const error = vi.fn();
    const ctx = { ...base, logger: { error } };
    const treeId = await emptyTree(ctx);
    const ids: ObjectId[] = [];
    for (let i = 0; i < 5; i += 1) {
      const parents = i === 0 ? [] : [ids[i - 1] as ObjectId];
      ids.push(await commitWith(ctx, treeId, 1700000000 + i, parents));
    }
    const gap = ids[2] as ObjectId;
    await removeLooseObject(ctx, gap);
    return { ctx, error, ids, gap };
  };

  describe('Given a history missing a commit part-way down', () => {
    describe('When mergeBase walks through the gap', () => {
      it('Then the line it logs carries the id of the commit it could not read', async () => {
        // Arrange
        const { ctx, error, ids, gap } = await gapHistory(await buildSeededContext());
        const sut = mergeBase;

        // Act
        await sut(ctx, [ids[0] as ObjectId, ids[4] as ObjectId]).catch(() => undefined);

        // Assert
        expect(error.mock.calls).toEqual([[`Could not read ${gap}`, { id: gap }]]);
      });
    });

    describe('When tryMergeBasesOf walks through the gap', () => {
      it('Then it logs the unreadable commit and then the parse failure, each with the commit id', async () => {
        // Arrange
        const { ctx, error, ids, gap } = await gapHistory(await buildSeededContext());
        const sut = tryMergeBasesOf;

        // Act
        const result = await sut(ctx, [ids[0] as ObjectId, ids[4] as ObjectId]);

        // Assert
        expect({ result, logged: error.mock.calls }).toEqual({
          result: undefined,
          logged: [
            [`Could not read ${gap}`, { id: gap }],
            [`could not parse commit ${gap}`, { id: gap }],
          ],
        });
      });
    });
  });

  describe('Given a reference naming the commit end as its tree', () => {
    describe('When inMergeBases types the ends', () => {
      it('Then the typing conflict it logs carries the id of the commit it was found in', async () => {
        // Arrange
        const base = await buildSeededContext();
        const error = vi.fn();
        const ctx = { ...base, logger: { error } };
        const commit = await writeRawCommit(ctx, await emptyTree(ctx), [], 'commit');
        const reference = await writeRawCommit(ctx, commit, [commit], 'reference');
        const sut = inMergeBases;

        // Act
        await sut(ctx, commit, reference);

        // Assert
        expect(error.mock.calls).toEqual([
          [`object ${commit} is a commit, not a tree`, expect.anything()],
          [`bad tree pointer ${commit} in commit ${reference}`, { id: reference }],
        ]);
      });
    });
  });
});

describe('inMergeBases depth-first reach over a commit-graph', () => {
  /** root <- target, root <- sibling (same generation as target) and tip <- sibling; all covered. */
  const siblingAtTargetGeneration = async () => {
    const ctx = await buildSeededContext();
    const treeId = await emptyTree(ctx);
    const root = await commitWith(ctx, treeId, 1, []);
    const target = await commitWith(ctx, treeId, 2, [root]);
    const sibling = await commitWith(ctx, treeId, 3, [root]);
    const tip = await commitWith(ctx, treeId, 4, [sibling]);
    await writeCommitGraph(ctx, [await asCommits(ctx, [root, target, sibling, tip])]);
    return { ctx, root, target, sibling, tip };
  };

  describe('Given a parent whose generation equals the target generation without being the target', () => {
    describe('When inMergeBases measures the target against the tip', () => {
      it('Then the walk descends into that parent, which is only floored strictly below the target', async () => {
        // Arrange
        const { ctx, root, target, sibling, tip } = await siblingAtTargetGeneration();
        const consult = vi.spyOn(readCommitMetaModule, 'readCommitMeta');
        const sut = inMergeBases;

        // Act
        const result = await sut(ctx, target, tip);

        // Assert
        expect({ result, consulted: consultedIds(consult) }).toEqual({
          result: false,
          consulted: new Set([target, tip, sibling, root]),
        });
      });
    });
  });

  /** target <- reaching <- tip, and tip's second parent `rival` hangs off a separate root. */
  const reachingParentBeforeRival = async () => {
    const ctx = await buildSeededContext();
    const treeId = await emptyTree(ctx);
    const target = await commitWith(ctx, treeId, 1, []);
    const reaching = await commitWith(ctx, treeId, 2, [target]);
    const otherRoot = await commitWith(ctx, treeId, 3, []);
    const rival = await commitWith(ctx, treeId, 4, [otherRoot]);
    const tip = await commitWith(ctx, treeId, 5, [reaching, rival]);
    await writeCommitGraph(ctx, [await asCommits(ctx, [target, reaching, otherRoot, rival, tip])]);
    return { ctx, target, reaching, rival, tip };
  };

  describe('Given a tip whose first parent reaches the target and whose second parent is unrelated', () => {
    describe('When inMergeBases measures the target against the tip', () => {
      it('Then it answers true without consulting the second parent', async () => {
        // Arrange
        const { ctx, target, reaching, rival, tip } = await reachingParentBeforeRival();
        const consult = vi.spyOn(readCommitMetaModule, 'readCommitMeta');
        const sut = inMergeBases;

        // Act
        const result = await sut(ctx, target, tip);

        // Assert
        expect({ result, consulted: consultedIds(consult) }).toEqual({
          result: true,
          consulted: new Set([target, tip, reaching]),
        });
        expect(consultedIds(consult).has(rival)).toBe(false);
      });

      it('Then every commit it consults is read exactly once', async () => {
        // Arrange
        const { ctx, target, tip } = await reachingParentBeforeRival();
        const consult = vi.spyOn(readCommitMetaModule, 'readCommitMeta');
        const sut = inMergeBases;

        // Act
        await sut(ctx, target, tip);

        // Assert
        const consulted = consultedList(consult);
        expect(consulted).toHaveLength(new Set(consulted).size);
      });
    });
  });
});

describe('inMergeBases depth-first reach over a parent whose pointers conflict', () => {
  describe('Given a commit-graph covering only the target and a reference whose parent lists a tree as its parent', () => {
    describe('When inMergeBases measures the target against the reference', () => {
      it("Then it logs git's typing lines for that parent and skips it", async () => {
        // Arrange
        const base = await buildSeededContext();
        const logged: string[] = [];
        const ctx = { ...base, logger: { error: (line: string) => logged.push(line) } };
        const tree = await emptyTree(ctx);
        const blob = await writeObject(ctx, {
          type: 'blob',
          content: new TextEncoder().encode('b'),
          id: '' as ObjectId,
        });
        const otherTree = await writeTree(ctx, [treeEntry('100644' as FileMode, 'b', blob)]);
        const parent = await writeRawCommit(ctx, otherTree, [tree], 'parent');
        const reference = await writeRawCommit(ctx, tree, [parent], 'reference');
        const target = await writeRawCommit(ctx, otherTree, [], 'target');
        await writeCommitGraph(ctx, [await asCommits(ctx, [target])]);
        const sut = inMergeBases;

        // Act
        const result = await sut(ctx, target, reference);

        // Assert
        expect({ result, logged }).toEqual({
          result: false,
          logged: [
            `object ${tree} is a tree, not a commit`,
            `bad parent ${tree} in commit ${parent}`,
          ],
        });
      });
    });
  });
});

describe('mergeBase octopus argument order', () => {
  /** `git merge-base --octopus --all d e` prints c, b and `e d` prints b, c on this very history. */
  const tiedCrissCross = async () => {
    const ctx = await buildSeededContext();
    const treeId = await emptyTree(ctx);
    const a = await commitNamed(ctx, treeId, 1000000000, [], 'a');
    const b = await commitNamed(ctx, treeId, 1000000100, [a], 'b');
    const c = await commitNamed(ctx, treeId, 1000000100, [a], 'c');
    const d = await commitNamed(ctx, treeId, 1000000200, [b, c], 'd');
    const e = await commitNamed(ctx, treeId, 1000000200, [c, b], 'e');
    return { ctx, b, c, d, e };
  };

  describe('Given a criss-cross whose two bases share a committer date', () => {
    describe.each([
      ['d then e', 'de', 'cb'],
      ['e then d', 'ed', 'bc'],
    ] as const)('When mergeBase folds %s with octopus', (_label, order, expected) => {
      it('Then it reports the bases in the order the fold of the given commits finds them', async () => {
        // Arrange
        const { ctx, ...named } = await tiedCrissCross();
        const pick = (letters: string) =>
          [...letters].map((l) => named[l as 'b' | 'c' | 'd' | 'e']);
        const sut = mergeBase;

        // Act
        const result = await sut(ctx, pick(order), { octopus: true, all: true });

        // Assert
        expect(result).toEqual(pick(expected));
      });
    });
  });
});

describe('mergeBasesFrom a fold step', () => {
  const STAMP = 1_700_000_000;

  interface S12 {
    readonly ctx: Context;
    readonly x1: ObjectId;
    readonly x2: ObjectId;
    readonly b1: ObjectId;
    readonly b2: ObjectId;
    readonly b3: ObjectId;
    readonly all: readonly ObjectId[];
  }

  const buildS12 = async (digits: string): Promise<S12> => {
    const ctx = await buildSeededContext();
    const tree = await emptyTree(ctx);
    const root = await commitNamed(ctx, tree, STAMP, [], 'o');
    const x1 = await commitNamed(ctx, tree, STAMP, [root], 'x1');
    const x2 = await commitNamed(ctx, tree, STAMP, [root], 'x2');
    const bs: ObjectId[] = [];
    for (const [i, digit] of [...digits].entries()) {
      const parents = digit === '1' ? [x1, x2] : [x2, x1];
      bs.push(await commitNamed(ctx, tree, STAMP, parents, `b${i + 1}`));
    }
    const [b1, b2, b3] = bs as [ObjectId, ObjectId, ObjectId];
    return { ctx, x1, x2, b1, b2, b3, all: [root, x1, x2, b1, b2, b3] };
  };

  const withGraph = async (s: S12): Promise<void> => {
    await writeCommitGraph(s.ctx, [await asCommits(s.ctx, s.all)]);
  };

  /** Both bases are x1 and x2, so the pinned last one fixes the whole order. */
  const orderEndingWith = (s: S12, name: string): ObjectId[] =>
    name === 'x1' ? [s.x2, s.x1] : [s.x1, s.x2];

  describe('Given the criss-cross s4 with equal dates', () => {
    const buildS4 = async () => {
      const ctx = await buildSeededContext();
      const tree = await emptyTree(ctx);
      const o = await commitNamed(ctx, tree, STAMP, [], 'o');
      const a1 = await commitNamed(ctx, tree, STAMP, [o], 'a1');
      const b1 = await commitNamed(ctx, tree, STAMP, [o], 'b1');
      const a3 = await commitNamed(ctx, tree, STAMP, [a1, b1], 'a3');
      const b3 = await commitNamed(ctx, tree, STAMP, [b1, a1], 'b3');
      return { ctx, a1, b1, a3, b3 };
    };

    describe('When both argument orders are walked for all bases', () => {
      it('Then the fixture reproduces the pinned orders', async () => {
        // Arrange
        const { ctx, a1, b1, a3, b3 } = await buildS4();

        // Act
        const forward = await mergeBasesOf(ctx, [a3, b3], { all: true });
        const reverse = await mergeBasesOf(ctx, [b3, a3], { all: true });

        // Assert
        expect(forward).toEqual([a1, b1]);
        expect(reverse).toEqual([b1, a1]);
      });
    });

    describe('When mergeBasesFrom(B3, A3) runs with a real first commit', () => {
      it('Then it answers mergeBasesOf order, B1 then A1', async () => {
        // Arrange
        const { ctx, a1, b1, a3, b3 } = await buildS4();
        const sut = mergeBasesFrom;

        // Act
        const result = await sut(ctx, b3, a3);

        // Assert
        expect(result).toEqual([b1, a1]);
      });
    });
  });

  describe.each([
    ['112', 'x2', 'x2', 'x1'],
    ['121', 'x2', 'x2', 'x2'],
    ['211', 'x1', 'x1', 'x2'],
    ['221', 'x1', 'x1', undefined],
  ] as const)('Given s12 %s', (digits, first, second, graphed) => {
    describe('When the first fold step runs from b1 against b2', () => {
      it('Then its last base is the pinned one', async () => {
        // Arrange
        const s = await buildS12(digits);
        const sut = mergeBasesFrom;

        // Act
        const result = await sut(s.ctx, s.b1, s.b2);

        // Assert
        expect(result).toEqual(orderEndingWith(s, first));
      });
    });

    describe('When the second fold step runs from the virtual commit over b1, b2 against b3', () => {
      it('Then its last base is the pinned one without a commit-graph', async () => {
        // Arrange
        const s = await buildS12(digits);
        const sut = mergeBasesFrom;

        // Act
        const result = await sut(s.ctx, { parents: [s.b1, s.b2] }, s.b3);

        // Assert
        expect(result).toEqual(orderEndingWith(s, second));
      });

      if (graphed !== undefined) {
        it('Then its last base is the pinned one with a commit-graph', async () => {
          // Arrange
          const s = await buildS12(digits);
          await withGraph(s);
          const sut = mergeBasesFrom;

          // Act
          const result = await sut(s.ctx, { parents: [s.b1, s.b2] }, s.b3);

          // Assert
          expect(result).toEqual(orderEndingWith(s, graphed));
        });
      }
    });
  });

  describe('Given a virtual commit nested in another virtual commit', () => {
    describe('When the walk runs against a fourth commit', () => {
      it('Then the bases are the reduced real ids', async () => {
        // Arrange
        const s = await buildS12('112');
        const tree = await emptyTree(s.ctx);
        const b4 = await commitNamed(s.ctx, tree, STAMP, [s.x1, s.x2], 'b4');
        const nested = { parents: [{ parents: [s.b1, s.b2] }, s.b3] } as const;
        const sut = mergeBasesFrom;

        // Act
        const result = await sut(s.ctx, nested, b4);

        // Assert
        expect([...result].sort()).toEqual([s.x1, s.x2].sort());
      });
    });
  });
});
