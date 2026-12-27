import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { add } from '../../../../src/application/commands/add.js';
import { branchCreate } from '../../../../src/application/commands/branch.js';
import { checkout } from '../../../../src/application/commands/checkout.js';
import { commit } from '../../../../src/application/commands/commit.js';
import {
  type DescribeOptions,
  describe as describeCmd,
} from '../../../../src/application/commands/describe.js';
import { init } from '../../../../src/application/commands/init.js';
import { mergeRun } from '../../../../src/application/commands/merge.js';
import { tagCreate } from '../../../../src/application/commands/tag.js';
import * as readObjectModule from '../../../../src/application/primitives/read-object.js';
import { readObject } from '../../../../src/application/primitives/read-object.js';
import { getRefStore } from '../../../../src/application/primitives/ref-store.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import { writeSymbolicRef } from '../../../../src/application/primitives/write-symbolic-ref.js';
import { TsgitError } from '../../../../src/domain/error.js';
import type {
  AuthorIdentity,
  CommitData,
  ObjectId,
  TagData,
} from '../../../../src/domain/objects/index.js';
import { RefName } from '../../../../src/domain/objects/object-id.js';
import type { Context } from '../../../../src/ports/context.js';
import { writeRawObjectBytes } from '../primitives/fixtures.js';
import { asBareContext } from './fixtures.js';

afterEach(() => {
  vi.restoreAllMocks();
});

const ident = (timestamp: number): AuthorIdentity => ({
  name: 'A U Thor',
  email: 'author@example.com',
  timestamp,
  timezoneOffset: '+0000',
});

const seed = async (): Promise<Context> => {
  const ctx = createMemoryContext();
  await init(ctx);
  return ctx;
};

let clock = 1_700_000_000;

const commitFile = async (ctx: Context, name: string): Promise<ObjectId> => {
  clock += 60;
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${name}.txt`, `${name}\n`);
  await add(ctx, [`${name}.txt`]);
  const result = await commit(ctx, {
    message: name,
    author: ident(clock),
    committer: ident(clock),
  });
  return result.id;
};

const annotatedTag = async (
  ctx: Context,
  name: string,
  target: ObjectId,
  taggerTime: number,
): Promise<void> => {
  const data: TagData = {
    object: target,
    objectType: 'commit',
    tagName: name,
    tagger: ident(taggerTime),
    message: `${name}\n`,
    extraHeaders: [],
  };
  const tagOid = await writeObject(ctx, { type: 'tag', id: '' as ObjectId, data });
  await tagCreate(ctx, { name, target: tagOid });
};

const tagObjectRef = async (
  ctx: Context,
  name: string,
  object: ObjectId,
  objectType: TagData['objectType'],
  taggerTime: number,
): Promise<ObjectId> => {
  const data: TagData = {
    object,
    objectType,
    tagName: name,
    tagger: ident(taggerTime),
    message: `${name}\n`,
    extraHeaders: [],
  };
  const oid = await writeObject(ctx, { type: 'tag', id: '' as ObjectId, data });
  await tagCreate(ctx, { name, target: oid });
  return oid;
};

const treeOf = async (ctx: Context, commitOid: ObjectId): Promise<ObjectId> => {
  const object = await readObject(ctx, commitOid);
  if (object.type !== 'commit') throw new Error('expected a commit');
  return object.data.tree;
};

const writeCommit = async (
  ctx: Context,
  tree: ObjectId,
  parents: ReadonlyArray<ObjectId>,
  message: string,
): Promise<ObjectId> => {
  clock += 60;
  const data: CommitData = {
    tree,
    parents,
    author: ident(clock),
    committer: ident(clock),
    message: `${message}\n`,
    extraHeaders: [],
  };
  return writeObject(ctx, { type: 'commit', id: '' as ObjectId, data });
};

const catchError = async (run: () => Promise<unknown>): Promise<TsgitError> => {
  try {
    await run();
  } catch (err) {
    if (err instanceof TsgitError) return err;
    throw err;
  }
  throw new Error('expected a TsgitError to be thrown');
};

describe('describe', () => {
  describe('Given the target commit itself is annotated-tagged', () => {
    describe('When describe runs at HEAD', () => {
      it('Then it reports the tag at distance 0, exact', async () => {
        // Arrange
        const ctx = await seed();
        const head = await commitFile(ctx, 'c1');
        await annotatedTag(ctx, 'v1.0', head, clock);

        // Act
        const result = await describeCmd(ctx);

        // Assert
        expect(result).toEqual({
          tag: RefName.from('refs/tags/v1.0'),
          name: 'v1.0',
          distance: 0,
          oid: head,
          exact: true,
          dirty: false,
        });
      });
    });
  });

  describe('Given two tied lightweight tags whose string order is not their byte order', () => {
    describe('When describe runs with tags', () => {
      it('Then it names HEAD by the byte-first tag', async () => {
        // Arrange
        const ctx = await seed();
        const c1 = await commitFile(ctx, 'c1');
        await tagCreate(ctx, { name: '\u{1F600}', target: c1 });
        await tagCreate(ctx, { name: '\uFF21', target: c1 });
        await commitFile(ctx, 'c2');

        // Act
        const result = await describeCmd(ctx, 'HEAD', { tags: true });

        // Assert
        expect(result.tag).toBe(RefName.from('refs/tags/\uFF21'));
      });
    });
  });

  describe('Given an annotated tag two commits behind HEAD', () => {
    describe('When describe runs', () => {
      it('Then the distance counts the commits between tag and HEAD', async () => {
        // Arrange
        const ctx = await seed();
        const c1 = await commitFile(ctx, 'c1');
        await annotatedTag(ctx, 'v1.0', c1, clock);
        await commitFile(ctx, 'c2');
        await commitFile(ctx, 'c3');

        // Act
        const result = await describeCmd(ctx);

        // Assert
        expect(result.name).toBe('v1.0');
        expect(result.distance).toBe(2);
        expect(result.exact).toBe(false);
      });
    });
  });

  describe('Given a nearer and a farther annotated tag', () => {
    describe('When describe runs', () => {
      it('Then the nearer tag wins', async () => {
        // Arrange
        const ctx = await seed();
        const c1 = await commitFile(ctx, 'c1');
        await annotatedTag(ctx, 'v1.0', c1, clock);
        const c2 = await commitFile(ctx, 'c2');
        await annotatedTag(ctx, 'v2.0', c2, clock);
        await commitFile(ctx, 'c3');

        // Act
        const result = await describeCmd(ctx);

        // Assert
        expect(result.name).toBe('v2.0');
        expect(result.distance).toBe(1);
      });
    });
  });

  describe('Given only a lightweight tag in default mode', () => {
    describe('When describe runs without tags', () => {
      it('Then it refuses with NO_ANNOTATED_NAMES', async () => {
        // Arrange
        const ctx = await seed();
        const c1 = await commitFile(ctx, 'c1');
        await tagCreate(ctx, { name: 'light', target: c1 });
        const head = await commitFile(ctx, 'c2');

        // Act
        const error = await catchError(() => describeCmd(ctx));

        // Assert
        expect(error.data).toEqual({ code: 'NO_ANNOTATED_NAMES', oid: head });
      });
    });

    describe('When describe runs with tags: true', () => {
      it('Then the lightweight tag is found', async () => {
        // Arrange
        const ctx = await seed();
        const c1 = await commitFile(ctx, 'c1');
        await tagCreate(ctx, { name: 'light', target: c1 });
        await commitFile(ctx, 'c2');

        // Act
        const result = await describeCmd(ctx, undefined, { tags: true });

        // Assert
        expect(result.name).toBe('light');
        expect(result.distance).toBe(1);
      });
    });
  });

  describe('Given a branch tip and an older annotated tag with all: true', () => {
    describe('When describe runs at the branch tip', () => {
      it('Then the depth-0 branch name beats the deeper tag', async () => {
        // Arrange
        const ctx = await seed();
        const c1 = await commitFile(ctx, 'c1');
        await annotatedTag(ctx, 'v1.0', c1, clock);
        const c2 = await commitFile(ctx, 'c2');
        await getRefStore(ctx).applyRefUpdates([
          { kind: 'set', name: RefName.from('refs/heads/feat'), id: c2 },
        ]);

        // Act
        const result = await describeCmd(ctx, c2, { all: true });

        // Assert
        expect(result.name).toBe('heads/feat');
        expect(result.tag).toBe(RefName.from('refs/heads/feat'));
        expect(result.distance).toBe(0);
      });
    });
  });

  describe('Given a merge whose two parents each carry a tag', () => {
    describe('When describe runs with firstParent', () => {
      it('Then only the first-parent tag is reachable', async () => {
        // Arrange — base, then two divergent commits (each tagged), then a merge
        // with parents [first, second]. firstParent follows only `first`.
        const ctx = await seed();
        const base = await commitFile(ctx, 'base');
        const tree = await treeOf(ctx, base);
        const second = await writeCommit(ctx, tree, [base], 'second');
        await annotatedTag(ctx, 'feat-tag', second, clock);
        const first = await writeCommit(ctx, tree, [base], 'first');
        await annotatedTag(ctx, 'main-tag', first, clock);
        const merge = await writeCommit(ctx, tree, [first, second], 'merge');

        // Act
        const result = await describeCmd(ctx, merge, { firstParent: true });

        // Assert
        expect(result.name).toBe('main-tag');
        expect(result.distance).toBe(1);
      });
    });

    describe('When describe runs over both parents', () => {
      it('Then a second-parent tag is reachable', async () => {
        // Arrange — same shape; the default walk sees both parents.
        const ctx = await seed();
        const base = await commitFile(ctx, 'base');
        const tree = await treeOf(ctx, base);
        const second = await writeCommit(ctx, tree, [base], 'second');
        await annotatedTag(ctx, 'feat-tag', second, clock);
        const merge = await writeCommit(ctx, tree, [base, second], 'merge');

        // Act
        const result = await describeCmd(ctx, merge);

        // Assert
        expect(result.name).toBe('feat-tag');
      });
    });
  });

  describe('Given no tags and always: true', () => {
    describe('When describe runs', () => {
      it('Then it falls back to the target oid with no tag', async () => {
        // Arrange
        const ctx = await seed();
        const head = await commitFile(ctx, 'c1');

        // Act
        const result = await describeCmd(ctx, undefined, { always: true });

        // Assert
        expect(result).toEqual({
          tag: undefined,
          name: '',
          distance: 0,
          oid: head,
          exact: false,
          dirty: false,
        });
      });
    });
  });

  describe('Given no tags and no always', () => {
    describe('When describe runs', () => {
      it('Then it refuses with NO_NAMES', async () => {
        // Arrange
        const ctx = await seed();
        const head = await commitFile(ctx, 'c1');

        // Act
        const error = await catchError(() => describeCmd(ctx));

        // Assert
        expect(error.data).toEqual({ code: 'NO_NAMES', oid: head });
      });
    });
  });

  describe('Given an annotated tag that does not reach the target', () => {
    describe('When describe runs on an ancestor of the tag', () => {
      it('Then it refuses with NO_REACHABLE_NAMES', async () => {
        // Arrange — the tag sits on c2, but we describe its ancestor c1, which
        // the tag does not reach.
        const ctx = await seed();
        const c1 = await commitFile(ctx, 'c1');
        const c2 = await commitFile(ctx, 'c2');
        await annotatedTag(ctx, 'v2.0', c2, clock);

        // Act
        const error = await catchError(() => describeCmd(ctx, c1));

        // Assert
        expect(error.data).toEqual({ code: 'NO_REACHABLE_NAMES', oid: c1 });
      });
    });
  });

  describe('Given exactMatch on an untagged commit', () => {
    describe('When describe runs', () => {
      it('Then it refuses with NO_EXACT_MATCH', async () => {
        // Arrange
        const ctx = await seed();
        const c1 = await commitFile(ctx, 'c1');
        await annotatedTag(ctx, 'v1.0', c1, clock);
        const head = await commitFile(ctx, 'c2');

        // Act
        const error = await catchError(() => describeCmd(ctx, undefined, { exactMatch: true }));

        // Assert
        expect(error.data).toEqual({ code: 'NO_EXACT_MATCH', oid: head });
      });
    });
  });

  describe('Given exactMatch with always on an untagged commit', () => {
    describe('When describe runs', () => {
      it('Then it falls back instead of refusing', async () => {
        // Arrange
        const ctx = await seed();
        await commitFile(ctx, 'c1');
        const head = await commitFile(ctx, 'c2');

        // Act
        const result = await describeCmd(ctx, undefined, { exactMatch: true, always: true });

        // Assert
        expect(result.tag).toBeUndefined();
        expect(result.oid).toBe(head);
      });
    });
  });

  describe('Given the candidate cap of 1 over two tags', () => {
    describe('When describe runs with candidates: 1', () => {
      it('Then it still reports the nearest tag with the exact distance', async () => {
        // Arrange
        const ctx = await seed();
        const c1 = await commitFile(ctx, 'c1');
        await annotatedTag(ctx, 'v1.0', c1, clock);
        const c2 = await commitFile(ctx, 'c2');
        await annotatedTag(ctx, 'v2.0', c2, clock);
        await commitFile(ctx, 'c3');

        // Act
        const result = await describeCmd(ctx, undefined, { candidates: 1 });

        // Assert
        expect(result.name).toBe('v2.0');
        expect(result.distance).toBe(1);
      });
    });
  });

  describe('Given a newer-dated tag farther than an older nearer tag across a merge', () => {
    // `side` sits on a newer commit (met first in date order) but is
    // structurally farther; `near` is older yet nearer. git's early-termination
    // freezes the candidate set once every name is collected, sorts on the
    // FROZEN partial depths (a `side`/`near` tie at depth 2), breaks the tie on
    // found order (`side` met first), then finalises only the winner's depth
    // (`side` 2 → its exact 3). So default describe keeps the farther, first-met
    // `side` — matching git — and `--candidates=1` does the same with one slot.
    const buildSplit = async (ctx: Context): Promise<ObjectId> => {
      const base = await commitFile(ctx, 'base');
      const tree = await treeOf(ctx, base);
      const n1 = await writeCommit(ctx, tree, [base], 'n1');
      const n2 = await writeCommit(ctx, tree, [n1], 'n2');
      await annotatedTag(ctx, 'near', n2, clock);
      const s1 = await writeCommit(ctx, tree, [base], 's1');
      await annotatedTag(ctx, 'side', s1, clock);
      return writeCommit(ctx, tree, [n2, s1], 'merge');
    };

    describe('When describe runs with the default candidate budget', () => {
      it('Then the farther, first-met tag wins at its finalised distance', async () => {
        // Arrange
        const ctx = await seed();
        const merge = await buildSplit(ctx);

        // Act
        const result = await describeCmd(ctx, merge);

        // Assert — frozen-depth tie broken by found order (side), then the
        // winner's depth is finalised from 2 to its exact 3.
        expect(result.name).toBe('side');
        expect(result.distance).toBe(3);
      });
    });

    describe('When describe runs with candidates: 1', () => {
      it('Then the cap spends its slot on the farther, first-met tag', async () => {
        // Arrange
        const ctx = await seed();
        const merge = await buildSplit(ctx);

        // Act
        const result = await describeCmd(ctx, merge, { candidates: 1 });

        // Assert
        expect(result.name).toBe('side');
        expect(result.distance).toBe(3);
      });
    });
  });

  describe('Given a lightweight tag keeps the name count above the qualifying set', () => {
    // Same inversion topology as above, but a lightweight tag on `n1` lifts the
    // total name count to 3 while only two annotated tags qualify. The collected
    // count can never reach the total, so the gave-up freeze never fires; the
    // walk runs to its natural end on full depths and the exhaustively-nearest
    // `near` wins — exactly as git does (it counts lightweight tags in its name
    // total too, so its gave-up break is likewise never reached).
    const buildSplitWithLightweight = async (ctx: Context): Promise<ObjectId> => {
      const base = await commitFile(ctx, 'base');
      const tree = await treeOf(ctx, base);
      const n1 = await writeCommit(ctx, tree, [base], 'n1');
      await tagCreate(ctx, { name: 'light', target: n1 });
      const n2 = await writeCommit(ctx, tree, [n1], 'n2');
      await annotatedTag(ctx, 'near', n2, clock);
      const s1 = await writeCommit(ctx, tree, [base], 's1');
      await annotatedTag(ctx, 'side', s1, clock);
      return writeCommit(ctx, tree, [n2, s1], 'merge');
    };

    describe('When describe runs with the default candidate budget', () => {
      it('Then the walk runs to the end and the nearest annotated tag wins', async () => {
        // Arrange
        const ctx = await seed();
        const merge = await buildSplitWithLightweight(ctx);

        // Act
        const result = await describeCmd(ctx, merge);

        // Assert
        expect(result.name).toBe('near');
        expect(result.distance).toBe(2);
      });
    });
  });

  describe('Given three tags where a later-met tag is nearer than the first-met one', () => {
    // `t2` is met first (newest) but `t1` is structurally nearer. With the full
    // budget every name is collected before the freeze, and the frozen sort makes
    // the nearer `t1` win; with a single slot the walk spends it on the first-met
    // `t2` and finalises that. So the candidate budget changes the answer — the
    // cap is load-bearing, not just the total-name count.
    const buildThreeTagSplit = async (ctx: Context): Promise<ObjectId> => {
      const base = await commitFile(ctx, 'base');
      const tree = await treeOf(ctx, base);
      const b0 = await writeCommit(ctx, tree, [base], 'b0');
      await annotatedTag(ctx, 't0', b0, clock);
      const b1a = await writeCommit(ctx, tree, [b0], 'b1a');
      const b1b = await writeCommit(ctx, tree, [b1a], 'b1b');
      await annotatedTag(ctx, 't1', b1b, clock);
      const b2a = await writeCommit(ctx, tree, [base], 'b2a');
      const b2b = await writeCommit(ctx, tree, [b2a], 'b2b');
      await annotatedTag(ctx, 't2', b2b, clock);
      return writeCommit(ctx, tree, [base, b2b, b1b], 'merge');
    };

    describe('When describe runs with the default candidate budget', () => {
      it('Then the frozen sort picks the nearer, later-met tag', async () => {
        // Arrange
        const ctx = await seed();
        const merge = await buildThreeTagSplit(ctx);

        // Act
        const result = await describeCmd(ctx, merge);

        // Assert
        expect(result.name).toBe('t1');
        expect(result.distance).toBe(3);
      });
    });

    describe('When describe runs with candidates: 1', () => {
      it('Then the single slot is spent on the first-met tag instead', async () => {
        // Arrange
        const ctx = await seed();
        const merge = await buildThreeTagSplit(ctx);

        // Act
        const result = await describeCmd(ctx, merge, { candidates: 1 });

        // Assert
        expect(result.name).toBe('t2');
        expect(result.distance).toBe(4);
      });
    });
  });

  describe('Given two annotated tags on one commit with different tagger dates', () => {
    describe('When describe runs', () => {
      it('Then the newer tagger date wins even when its name sorts later', async () => {
        // Arrange — `aaa` sorts first but is older; `bbb` sorts later but newer.
        const ctx = await seed();
        const head = await commitFile(ctx, 'c1');
        await annotatedTag(ctx, 'aaa', head, 1_000);
        await annotatedTag(ctx, 'bbb', head, 2_000);

        // Act
        const result = await describeCmd(ctx);

        // Assert
        expect(result.name).toBe('bbb');
      });
    });
  });

  describe('Given match and exclude globs', () => {
    describe('When describe filters candidate tags', () => {
      it('Then only matching, non-excluded tags are considered', async () => {
        // Arrange
        const ctx = await seed();
        const c1 = await commitFile(ctx, 'c1');
        await annotatedTag(ctx, 'v1.0', c1, clock);
        const c2 = await commitFile(ctx, 'c2');
        await annotatedTag(ctx, 'rc-1', c2, clock);
        await commitFile(ctx, 'c3');

        // Act
        const result = await describeCmd(ctx, undefined, { match: 'v*', exclude: 'rc*' });

        // Assert — rc-1 (nearer) is filtered out, leaving v1.0.
        expect(result.name).toBe('v1.0');
        expect(result.distance).toBe(2);
      });
    });
  });

  describe('Given a working tree with a tracked change and dirty: true', () => {
    describe('When describe runs', () => {
      it('Then the result is marked dirty', async () => {
        // Arrange
        const ctx = await seed();
        const head = await commitFile(ctx, 'c1');
        await annotatedTag(ctx, 'v1.0', head, clock);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c1.txt`, 'changed\n');

        // Act
        const result = await describeCmd(ctx, undefined, { dirty: true });

        // Assert
        expect(result.dirty).toBe(true);
        expect(result.name).toBe('v1.0');
      });
    });
  });

  describe('Given a clean working tree and dirty: true', () => {
    describe('When describe runs', () => {
      it('Then the result is not dirty', async () => {
        // Arrange
        const ctx = await seed();
        const head = await commitFile(ctx, 'c1');
        await annotatedTag(ctx, 'v1.0', head, clock);

        // Act
        const result = await describeCmd(ctx, undefined, { dirty: true });

        // Assert
        expect(result.dirty).toBe(false);
      });
    });
  });

  describe('Given an untracked file only and dirty: true', () => {
    describe('When describe runs', () => {
      it('Then untracked files do not count as dirty', async () => {
        // Arrange
        const ctx = await seed();
        const head = await commitFile(ctx, 'c1');
        await annotatedTag(ctx, 'v1.0', head, clock);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/untracked.txt`, 'u\n');

        // Act
        const result = await describeCmd(ctx, undefined, { dirty: true });

        // Assert
        expect(result.dirty).toBe(false);
      });
    });
  });

  describe('Given a staged-only tracked change and dirty: true', () => {
    describe('When describe runs', () => {
      it('Then the result is marked dirty (the staged column counts)', async () => {
        // Arrange — change c1.txt and stage it, so the working tree matches the
        // index but the index differs from HEAD (git's `D `/`M ` staged column).
        const ctx = await seed();
        const head = await commitFile(ctx, 'c1');
        await annotatedTag(ctx, 'v1.0', head, clock);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c1.txt`, 'changed\n');
        await add(ctx, ['c1.txt']);

        // Act
        const result = await describeCmd(ctx, undefined, { dirty: true });

        // Assert
        expect(result.dirty).toBe(true);
        expect(result.name).toBe('v1.0');
      });
    });
  });

  describe('Given a staged-only tracked change and broken: true', () => {
    describe('When describe runs', () => {
      it('Then the staged change is still detected as dirty', async () => {
        // Arrange — broken also routes through the dirtiness check; a staged-only
        // change must register there too.
        const ctx = await seed();
        const head = await commitFile(ctx, 'c1');
        await annotatedTag(ctx, 'v1.0', head, clock);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c1.txt`, 'changed\n');
        await add(ctx, ['c1.txt']);

        // Act
        const result = await describeCmd(ctx, undefined, { broken: true });

        // Assert
        expect(result.dirty).toBe(true);
      });
    });
  });

  describe('Given a conflicted index (mid-merge) and dirty: true', () => {
    describe('When describe runs', () => {
      it('Then the unmerged paths count as dirty', async () => {
        // Arrange — a content/content merge conflict leaves stages 1/2/3 in the
        // index; git's `diff-index HEAD` reports a mid-merge index as dirty even
        // though no path appears in the staged or working-tree columns.
        const ctx = await seed();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'shared\n');
        await add(ctx, ['file.txt']);
        const base = await commit(ctx, { message: 'base', author: ident(clock) });
        await annotatedTag(ctx, 'v1.0', base.id, clock);
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'FEATURE\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'on-feature', author: ident(clock) });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/file.txt`, 'MAIN\n');
        await add(ctx, ['file.txt']);
        await commit(ctx, { message: 'on-main', author: ident(clock) });
        await mergeRun(ctx, { rev: 'feature', author: ident(clock) });

        // Act
        const result = await describeCmd(ctx, undefined, { dirty: true });

        // Assert
        expect(result.dirty).toBe(true);
        expect(result.name).toBe('v1.0');
      });
    });
  });

  describe('Given dirty: true together with an explicit commit-ish', () => {
    describe('When describe runs', () => {
      it('Then it refuses with INVALID_OPTION', async () => {
        // Arrange
        const ctx = await seed();
        const head = await commitFile(ctx, 'c1');
        await annotatedTag(ctx, 'v1.0', head, clock);

        // Act
        const error = await catchError(() => describeCmd(ctx, head, { dirty: true }));

        // Assert
        expect(error.data).toMatchObject({
          code: 'INVALID_OPTION',
          option: 'dirty',
          reason: 'option dirty and commit-ishes cannot be used together',
        });
      });
    });
  });

  describe('Given a negative candidates count', () => {
    describe('When describe runs', () => {
      it('Then it refuses with INVALID_OPTION', async () => {
        // Arrange
        const ctx = await seed();
        await commitFile(ctx, 'c1');

        // Act
        const error = await catchError(() => describeCmd(ctx, undefined, { candidates: -1 }));

        // Assert
        expect(error.data).toMatchObject({
          code: 'INVALID_OPTION',
          option: 'candidates',
          reason: 'expected a non-negative integer, got -1',
        });
      });
    });
  });

  describe('Given a tag that peels to a tree, not a commit', () => {
    describe('When describe runs', () => {
      it('Then the tree tag is skipped and the commit tag is used', async () => {
        // Arrange
        const ctx = await seed();
        const c1 = await commitFile(ctx, 'c1');
        await annotatedTag(ctx, 'v1.0', c1, clock);
        const tree = await treeOf(ctx, c1);
        const treeTag: TagData = {
          object: tree,
          objectType: 'tree',
          tagName: 'tree-tag',
          tagger: ident(clock),
          message: 'tree\n',
          extraHeaders: [],
        };
        const treeTagOid = await writeObject(ctx, {
          type: 'tag',
          id: '' as ObjectId,
          data: treeTag,
        });
        await tagCreate(ctx, { name: 'tree-tag', target: treeTagOid });
        await commitFile(ctx, 'c2');

        // Act
        const result = await describeCmd(ctx);

        // Assert — the tree tag peels to a tree and is dropped, leaving v1.0; named as the
        // target it is neither a commit nor a blob, as git refuses it.
        expect(result.name).toBe('v1.0');
        // And describing the tree oid itself refuses — the dropped tree tag must
        // not be mapped onto the tree (which would let it exact-match).
        const onTree = await catchError(() => describeCmd(ctx, tree));
        expect(onTree.data).toEqual({
          code: 'DESCRIBE_NEITHER_COMMIT_NOR_BLOB',
          revision: tree,
        });
      });
    });
  });

  describe('Given a symbolic ref among the refs under all', () => {
    describe('When describe runs with all: true', () => {
      it('Then the symbolic ref is skipped', async () => {
        // Arrange
        const ctx = await seed();
        const c1 = await commitFile(ctx, 'c1');
        await writeSymbolicRef(
          ctx,
          RefName.from('refs/remotes/origin/HEAD'),
          RefName.from('refs/heads/main'),
        );

        // Act
        const result = await describeCmd(ctx, c1, { all: true });

        // Assert — the symbolic origin/HEAD is skipped; heads/main resolves directly.
        expect(result.name).toBe('heads/main');
        expect(result.exact).toBe(true);
      });
    });
  });

  describe('Given a tree object as the target', () => {
    describe('When describe runs', () => {
      it('Then it refuses neither a commit nor blob, as git does', async () => {
        // Arrange
        const ctx = await seed();
        const c1 = await commitFile(ctx, 'c1');
        await annotatedTag(ctx, 'v1.0', c1, clock);
        const tree = await treeOf(ctx, c1);

        // Act
        const error = await catchError(() => describeCmd(ctx, tree));

        // Assert
        expect(error.data).toEqual({ code: 'DESCRIBE_NEITHER_COMMIT_NOR_BLOB', revision: tree });
      });
    });
  });

  describe('Given candidates: 0 on an exactly-tagged HEAD', () => {
    describe('When describe runs', () => {
      it('Then 0 is a valid count and the exact tag is returned', async () => {
        // Arrange
        const ctx = await seed();
        const head = await commitFile(ctx, 'c1');
        await annotatedTag(ctx, 'v1.0', head, clock);

        // Act
        const result = await describeCmd(ctx, undefined, { candidates: 0 });

        // Assert
        expect(result).toMatchObject({ name: 'v1.0', distance: 0, exact: true });
      });
    });
  });

  describe('Given exactMatch on an exactly-tagged commit', () => {
    describe('When describe runs', () => {
      it('Then it returns that tag at distance 0', async () => {
        // Arrange
        const ctx = await seed();
        const head = await commitFile(ctx, 'c1');
        await annotatedTag(ctx, 'v1.0', head, clock);

        // Act
        const result = await describeCmd(ctx, undefined, { exactMatch: true });

        // Assert
        expect(result).toMatchObject({ name: 'v1.0', distance: 0, exact: true });
      });
    });
  });

  describe('Given a lightweight tag on HEAD itself in default mode', () => {
    describe('When describe runs', () => {
      it('Then the lightweight tag does not satisfy the exact short-circuit', async () => {
        // Arrange
        const ctx = await seed();
        const head = await commitFile(ctx, 'c1');
        await tagCreate(ctx, { name: 'light', target: head });

        // Act
        const error = await catchError(() => describeCmd(ctx));

        // Assert — a priority-1 tag must not exact-match in annotated-only mode.
        expect(error.data).toEqual({ code: 'NO_ANNOTATED_NAMES', oid: head });
      });
    });
  });

  describe('Given broken: true with an explicit commit-ish', () => {
    describe('When describe runs', () => {
      it('Then it refuses with INVALID_OPTION', async () => {
        // Arrange
        const ctx = await seed();
        const head = await commitFile(ctx, 'c1');
        await annotatedTag(ctx, 'v1.0', head, clock);

        // Act
        const error = await catchError(() => describeCmd(ctx, head, { broken: true }));

        // Assert
        expect(error.data).toMatchObject({ code: 'INVALID_OPTION', option: 'dirty' });
      });
    });
  });

  describe('Given broken: true with a tracked change', () => {
    describe('When describe runs', () => {
      it('Then it reports dirty', async () => {
        // Arrange
        const ctx = await seed();
        const head = await commitFile(ctx, 'c1');
        await annotatedTag(ctx, 'v1.0', head, clock);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c1.txt`, 'changed\n');

        // Act
        const result = await describeCmd(ctx, undefined, { broken: true });

        // Assert
        expect(result.dirty).toBe(true);
      });
    });
  });

  describe('Given a tracked change but neither dirty nor broken', () => {
    describe('When describe runs', () => {
      it('Then the result is not marked dirty (the check is gated)', async () => {
        // Arrange
        const ctx = await seed();
        const head = await commitFile(ctx, 'c1');
        await annotatedTag(ctx, 'v1.0', head, clock);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c1.txt`, 'changed\n');

        // Act
        const result = await describeCmd(ctx);

        // Assert
        expect(result.dirty).toBe(false);
      });
    });
  });

  describe('Given a capped search over a merge with a tagged sibling branch', () => {
    describe('When describe runs with candidates: 1', () => {
      it('Then the winner depth is finalised past the cap (counts the sibling)', async () => {
        // Arrange — M = mergeRun(a1, b1), each tagged. b1 is newer so its tag is
        // found first (and capped as the winner); a1 is the gave-up commit whose
        // branch the finish phase must still count into the winner's depth.
        const ctx = await seed();
        const base = await commitFile(ctx, 'base');
        const tree = await treeOf(ctx, base);
        const a1 = await writeCommit(ctx, tree, [base], 'a1');
        await annotatedTag(ctx, 'tag-a', a1, clock);
        const b1 = await writeCommit(ctx, tree, [base], 'b1');
        await annotatedTag(ctx, 'tag-b', b1, clock);
        const merge = await writeCommit(ctx, tree, [a1, b1], 'merge');

        // Act
        const result = await describeCmd(ctx, merge, { candidates: 1 });

        // Assert — |tag-b..merge| = { merge, a1 } = 2.
        expect(result.name).toBe('tag-b');
        expect(result.distance).toBe(2);
      });
    });
  });

  describe('Given a detached HEAD and all: true', () => {
    describe('When describe runs', () => {
      it('Then HEAD is excluded as a name (only real refs count)', async () => {
        // Arrange — detach HEAD onto c1; `refs/heads/main` still names c1.
        const ctx = await seed();
        const c1 = await commitFile(ctx, 'c1');
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, `${c1}\n`);

        // Act
        const result = await describeCmd(ctx, c1, { all: true });

        // Assert — git never names a commit `HEAD`; only `heads/main` qualifies.
        expect(result.name).toBe('heads/main');
      });
    });
  });

  describe('Given a seven-deep tag chain', () => {
    describe('When describe runs', () => {
      it('Then the outermost, newest tag names the commit, as git peels to any depth', async () => {
        // Arrange — seven nested annotated tags on c1 with increasing dates.
        const ctx = await seed();
        const c1 = await commitFile(ctx, 'c1');
        let prev = c1;
        let prevType: TagData['objectType'] = 'commit';
        for (let i = 1; i <= 7; i += 1) {
          prev = await tagObjectRef(ctx, `t${i}`, prev, prevType, 1_000 + i);
          prevType = 'tag';
        }

        // Act
        const result = await describeCmd(ctx);

        // Assert
        expect(result.name).toBe('t7');
      });
    });
  });

  describe('Given a nested annotated tag and a sibling tag on one commit', () => {
    describe('When describe runs', () => {
      it('Then the outermost tagger date drives the dedup', async () => {
        // Arrange — c1 carries `outer` (a tag of a tag, outermost date 3000),
        // `inner` (its inner tag, date 1000), and `sibling` (date 2000). The
        // newest outermost date (outer, 3000) must win.
        const ctx = await seed();
        const c1 = await commitFile(ctx, 'c1');
        const innerOid = await tagObjectRef(ctx, 'inner', c1, 'commit', 1_000);
        await tagObjectRef(ctx, 'sibling', c1, 'commit', 2_000);
        await tagObjectRef(ctx, 'outer', innerOid, 'tag', 3_000);

        // Act
        const result = await describeCmd(ctx);

        // Assert
        expect(result.name).toBe('outer');
      });
    });
  });
});

describe('describe --contains', () => {
  describe('Given an annotated tag a commit ahead of the target', () => {
    describe('When describe runs with contains', () => {
      it('Then it delegates to name-rev and names the containing tag', async () => {
        // Arrange
        const ctx = await seed();
        const c0 = await commitFile(ctx, 'c0');
        const c1 = await commitFile(ctx, 'c1');
        await annotatedTag(ctx, 'v1.0', c1, clock);

        // Act
        const result = await describeCmd(ctx, c0, { contains: true });

        // Assert
        expect(result).toEqual({
          oid: c0,
          ref: RefName.from('refs/tags/v1.0'),
          tagDeref: true,
          steps: [{ kind: 'ancestor', count: 1 }],
          abbreviated: false,
        });
      });
    });
  });

  describe('Given a commit reachable only from a branch', () => {
    describe('When describe runs with contains and all', () => {
      it('Then it considers every ref and names the branch', async () => {
        // Arrange
        const ctx = await seed();
        const head = await commitFile(ctx, 'c1');

        // Act
        const result = await describeCmd(ctx, head, { contains: true, all: true });

        // Assert
        expect(result?.ref).toBe(RefName.from('refs/heads/main'));
      });
    });

    describe('When describe runs with contains in the default tags mode', () => {
      it('Then it refuses (no tag contains the commit)', async () => {
        // Arrange
        const ctx = await seed();
        const head = await commitFile(ctx, 'c1');

        // Act
        const error = await catchError(() => describeCmd(ctx, head, { contains: true }));

        // Assert
        expect(error.data).toMatchObject({ code: 'CANNOT_DESCRIBE', oid: head });
      });

      it('Then with always it returns an undefined-ref result instead', async () => {
        // Arrange
        const ctx = await seed();
        const head = await commitFile(ctx, 'c1');

        // Act
        const result = await describeCmd(ctx, head, { contains: true, always: true });

        // Assert
        expect(result).toEqual({
          oid: head,
          ref: undefined,
          tagDeref: false,
          steps: [],
          abbreviated: false,
        });
      });
    });
  });

  describe('Given two tags and a contains match pattern', () => {
    describe('When describe runs with contains and match', () => {
      it('Then the match is scoped to refs/tags and filters the names', async () => {
        // Arrange
        const ctx = await seed();
        const c0 = await commitFile(ctx, 'c0');
        const c1 = await commitFile(ctx, 'c1');
        await annotatedTag(ctx, 'release-1', c1, clock);
        await annotatedTag(ctx, 'beta-1', c1, clock);

        // Act
        const result = await describeCmd(ctx, c0, { contains: true, match: 'release-*' });

        // Assert
        expect(result?.ref).toBe(RefName.from('refs/tags/release-1'));
      });
    });
  });

  describe('Given contains combined with an ancestor-walk option', () => {
    const cases: ReadonlyArray<[string, DescribeOptions]> = [
      ['candidates', { candidates: 1 }],
      ['exactMatch', { exactMatch: true }],
      ['firstParent', { firstParent: true }],
      ['dirty', { dirty: true }],
      ['broken', { broken: true }],
    ];
    for (const [option, extra] of cases) {
      describe(`When describe runs with contains and ${option}`, () => {
        it('Then it refuses with INVALID_OPTION', async () => {
          // Arrange
          const ctx = await seed();
          await commitFile(ctx, 'c1');

          // Act
          const error = await catchError(() =>
            describeCmd(ctx, undefined, { contains: true, ...extra }),
          );

          // Assert
          expect(error.data).toMatchObject({
            code: 'INVALID_OPTION',
            option,
            reason: `option ${option} cannot be combined with contains`,
          });
        });
      });
    }
  });
});

const withCountedObjectReads = (ctx: Context): { counted: Context; reads: () => number } => {
  // Arrange already warmed ctx.deltaCache (ref-target verification runs
  // inside every commit()/tagCreate() call); clear it so the count below
  // reflects the walk's own reads, not arrange's leftovers.
  ctx.deltaCache.clear();
  let count = 0;
  const baseFs = ctx.fs;
  const countedFs: Context['fs'] = {
    ...baseFs,
    read: (path) => {
      if (path.includes('objects/')) {
        count += 1;
      }
      return baseFs.read(path);
    },
  };
  return { counted: { ...ctx, fs: countedFs }, reads: () => count };
};

describe('Given a deep chain with an annotated tag three commits below HEAD', () => {
  const arrange = async (): Promise<{ counted: Context; reads: () => number }> => {
    const ctx = await seed();
    const oids: ObjectId[] = [];
    for (let i = 0; i < 30; i += 1) {
      oids.push(await commitFile(ctx, `c${i}`));
    }
    const target = oids[26] as ObjectId;
    clock += 60;
    await annotatedTag(ctx, 'near', target, clock);
    return withCountedObjectReads(ctx);
  };

  describe('When describing HEAD', () => {
    it('Then the near tag is selected at distance three', async () => {
      // Arrange
      const { counted } = await arrange();

      // Act
      const result = await describeCmd(counted);

      // Assert
      expect(result.name).toBe('near');
      expect(result.distance).toBe(3);
    });

    it('Then the walk stops at the covered last path instead of reading the whole chain', async () => {
      // Arrange
      const { counted, reads } = await arrange();

      // Act
      await describeCmd(counted);

      // Assert — withCountedObjectReads clears ctx.deltaCache before the Act
      // phase, so arrange's ref-target-verification residue (every commit
      // and the tag were re-verified when their ref was written) cannot mask
      // the walk's own reads. 5 real touches (the tag object plus HEAD, its
      // two ancestors and the tagged commit) proves the walk stopped well
      // short of the 30-commit chain.
      expect(reads()).toBe(5);
    });
  });
});

describe('Given only a lightweight tag on a deep chain in tags mode', () => {
  describe('When describing HEAD', () => {
    it('Then no annotated candidate exists so the walk reads the full chain', async () => {
      // Arrange
      const ctx = await seed();
      const oids: ObjectId[] = [];
      for (let i = 0; i < 10; i += 1) {
        oids.push(await commitFile(ctx, `l${i}`));
      }
      await tagCreate(ctx, { name: 'light', target: oids[6] as ObjectId });
      await tagCreate(ctx, { name: 'light-deep', target: oids[0] as ObjectId });
      const { counted, reads } = withCountedObjectReads(ctx);

      // Act
      const result = await describeCmd(counted, undefined, { tags: true });

      // Assert — with ctx.deltaCache cleared before the Act phase, the walk
      // touches every one of the 10 commits: no annotated candidate exists to
      // let it freeze early, so it reads the full chain — in contrast to the
      // bounded 5-read walk above.
      expect(result.name).toBe('light');
      expect(result.distance).toBe(3);
      expect(reads()).toBe(10);
    });
  });
});

describe('Given two annotated tags tied on sibling legs above a deep ancestry', () => {
  describe('When describing the merge of both legs', () => {
    it('Then the finalisation stops once the last path is covered by the winner', async () => {
      // Arrange
      const ctx = await seed();
      for (let i = 0; i < 5; i += 1) {
        await commitFile(ctx, `deep${i}`);
      }
      const base = await commitFile(ctx, 'base');
      const tree = await treeOf(ctx, base);
      const x = await writeCommit(ctx, tree, [base], 'x');
      const y = await writeCommit(ctx, tree, [base], 'y');
      const m = await writeCommit(ctx, tree, [x, y], 'm');
      clock += 60;
      await annotatedTag(ctx, 'tx', x, clock);
      clock += 60;
      await annotatedTag(ctx, 'ty', y, clock);
      const { counted, reads } = withCountedObjectReads(ctx);

      // Act
      const result = await describeCmd(counted, m);

      // Assert — with ctx.deltaCache cleared before the Act phase, the walk
      // still touches only 6 objects: both tag objects (peeled to build the
      // candidate map) plus `m`, `x`, `y` and `base` — the finalisation stops
      // once the last path is covered, never descending into the 5-commit
      // tail below `base`.
      expect(result.name).toBe('ty');
      expect(result.distance).toBe(2);
      expect(reads()).toBe(6);
    });
  });
});

describe('Given a frozen winner whose coverage reaches the frontier only later', () => {
  describe('When describing the merge of a tagged leg and an untagged leg', () => {
    it('Then the finalisation walks past the uncovered frontier and stops once it is covered', async () => {
      // Arrange
      const ctx = await seed();
      for (let i = 0; i < 5; i += 1) {
        await commitFile(ctx, `deep${i}`);
      }
      const base = await commitFile(ctx, 'base');
      const tree = await treeOf(ctx, base);
      const side = await writeCommit(ctx, tree, [base], 'side');
      const x = await writeCommit(ctx, tree, [base], 'x');
      const m = await writeCommit(ctx, tree, [x, side], 'm');
      clock += 60;
      await annotatedTag(ctx, 'tx', x, clock);
      const { counted, reads } = withCountedObjectReads(ctx);

      // Act
      const result = await describeCmd(counted, m);

      // Assert — with ctx.deltaCache cleared before the Act phase, the walk
      // still touches only 5 objects: the tag object (peeled to build the
      // candidate map) plus `m`, `x`, `side` and `base` — the finalisation
      // walks past the uncovered frontier (`side`) and stops once it is
      // covered, never descending into the 5-commit tail below `base`.
      expect(result.name).toBe('tx');
      expect(result.distance).toBe(2);
      expect(reads()).toBe(5);
    });
  });
});

describe('Given an annotated tag on a side leg that does not cover the deeper chain', () => {
  describe('When describing the merge of both legs', () => {
    it('Then the collection keeps walking past frontier-empty pops the tag does not cover', async () => {
      // Arrange
      const ctx = await seed();
      const root = await commitFile(ctx, 'root');
      const tree = await treeOf(ctx, root);
      const x1 = await writeCommit(ctx, tree, [root], 'x1');
      const x2 = await writeCommit(ctx, tree, [x1], 'x2');
      const y = await writeCommit(ctx, tree, [root], 'y');
      const m = await writeCommit(ctx, tree, [x2, y], 'm');
      clock += 60;
      await annotatedTag(ctx, 'ty', y, clock);
      clock += 60;
      await annotatedTag(ctx, 't-root', root, clock);
      const { counted, reads } = withCountedObjectReads(ctx);

      // Act
      const result = await describeCmd(counted, m);

      // Assert — with ctx.deltaCache cleared before the Act phase, the walk
      // touches all 7 objects in this DAG (both tag objects plus `root`,
      // `x1`, `x2`, `y` and `m`): `t-root` cannot be registered until `root`
      // itself is popped, so the collection keeps walking past `x2`'s and
      // `x1`'s frontier-empty pops instead of stopping once `ty`'s leg alone
      // looks covered.
      expect(result.name).toBe('ty');
      expect(result.distance).toBe(3);
      expect(reads()).toBe(7);
    });
  });
});

describe('Given a merged orphan history whose nearest-so-far tag does not cover the last path', () => {
  describe('When describing the merge commit', () => {
    it('Then the freeze elects the first-found tag and finalises its depth across the orphan side', async () => {
      // Arrange
      const ctx = await seed();
      const rb0 = await commitFile(ctx, 'rb0');
      const tree = await treeOf(ctx, rb0);
      const rb1 = await writeCommit(ctx, tree, [rb0], 'rb1');
      const rb2 = await writeCommit(ctx, tree, [rb1], 'rb2');
      const a0 = await writeCommit(ctx, tree, [], 'a0');
      const a1 = await writeCommit(ctx, tree, [a0], 'a1');
      const a2 = await writeCommit(ctx, tree, [a1], 'a2');
      const m = await writeCommit(ctx, tree, [a2, rb2], 'm');
      clock += 60;
      await annotatedTag(ctx, 'ta', a1, clock);
      clock += 60;
      await annotatedTag(ctx, 'tb', rb2, clock);

      // Act
      const result = await describeCmd(ctx, m);

      // Assert
      expect(result.name).toBe('ta');
      expect(result.distance).toBe(5);
    });
  });
});

describe('Given a lightweight tag defers the freeze while an uncovered orphan tail trails the tag', () => {
  describe('When describing the merge of the annotated leg and the orphan tail', () => {
    it('Then every uncovered orphan commit counts toward the distance', async () => {
      // Arrange — `light` lifts the name count to 2 so the single annotated
      // candidate never freezes; the collection walk therefore runs on past the
      // annotated `ta` down the uncovered orphan tail o2->o1->o0, whose commits
      // must each advance the distance. `ta` is newer than the orphan tail so it
      // registers before the tail is popped.
      const ctx = await seed();
      const base = await commitFile(ctx, 'base');
      const tree = await treeOf(ctx, base);
      const o0 = await writeCommit(ctx, tree, [], 'o0');
      const o1 = await writeCommit(ctx, tree, [o0], 'o1');
      const o2 = await writeCommit(ctx, tree, [o1], 'o2');
      await tagCreate(ctx, { name: 'light', target: o0 });
      const a1 = await writeCommit(ctx, tree, [], 'a1');
      await annotatedTag(ctx, 'ta', a1, clock);
      const merge = await writeCommit(ctx, tree, [a1, o2], 'merge');

      // Act
      const result = await describeCmd(ctx, merge);

      // Assert — ta..merge = { merge, o2, o1, o0 } = 4.
      expect(result.name).toBe('ta');
      expect(result.distance).toBe(4);
    });
  });
});

describe('Given a covered base is popped while an uncovered leg is still queued', () => {
  describe('When describing the merge of the tagged leg and the uncovered leg', () => {
    it('Then the uncovered leg still counts toward the winner distance', async () => {
      // Arrange — the covered region (baseC, W) is newer than the uncovered leg
      // u2->u1->u0, so it drains first; when the covered baseC is popped the
      // uncovered u2 is the sole queued commit. Reaching a covered pop must not
      // stop the finalisation while an uncovered commit remains reachable.
      const ctx = await seed();
      const seedC = await commitFile(ctx, 'seedC');
      const tree = await treeOf(ctx, seedC);
      const u0 = await writeCommit(ctx, tree, [], 'u0');
      const u1 = await writeCommit(ctx, tree, [u0], 'u1');
      const u2 = await writeCommit(ctx, tree, [u1], 'u2');
      const baseC = await writeCommit(ctx, tree, [], 'baseC');
      const w = await writeCommit(ctx, tree, [baseC], 'w');
      await annotatedTag(ctx, 'w', w, clock);
      const merge = await writeCommit(ctx, tree, [w, u2], 'merge');

      // Act
      const result = await describeCmd(ctx, merge);

      // Assert — w..merge = { merge, u2, u1, u0 } = 4.
      expect(result.name).toBe('w');
      expect(result.distance).toBe(4);
    });
  });
});

describe('Given two equal-depth tags whose winner leg is popped while the rival leg is still queued', () => {
  describe('When describing the merge that reaches the winner leg and the rival leg', () => {
    it('Then the rival-tag commits still count toward the winner distance', async () => {
      // Arrange — two tags tie at depth 4; the newer `win` (met first in date
      // order) takes the tie. During finalisation the walk pops `win`'s covered
      // commits while the rival `lose` leg — reachable from the merge but not
      // from `win` — is still queued with its own reach marks. The finalisation
      // break must not fire on a covered pop merely because every queued commit
      // is a rival-only commit; each rival commit must advance the distance.
      const ctx = await seed();
      const root = await commitFile(ctx, 'root');
      const tree = await treeOf(ctx, root);
      const b1 = await writeCommit(ctx, tree, [root], 'b1');
      const b2 = await writeCommit(ctx, tree, [root], 'b2');
      const loseTip = await writeCommit(ctx, tree, [b1], 'loseTip');
      const winTip = await writeCommit(ctx, tree, [b2], 'winTip');
      await annotatedTag(ctx, 'lose', loseTip, clock);
      await annotatedTag(ctx, 'win', winTip, clock);
      await writeCommit(ctx, tree, [b1, loseTip], 'dangling');
      const inner = await writeCommit(ctx, tree, [b1, winTip], 'inner');
      const head = await writeCommit(ctx, tree, [inner, loseTip], 'head');

      // Act
      const result = await describeCmd(ctx, head);

      // Assert — win..head = { head, inner, loseTip, b1 } = 4; an early
      // finalisation break would drop the rival leg and report 3.
      expect(result.name).toBe('win');
      expect(result.distance).toBe(4);
    });
  });
});

describe('Given no names and a deep history to walk', () => {
  describe('When describe refuses', () => {
    it('Then it bails without walking the history', async () => {
      // Arrange — no tags, so the candidate set freezes empty on the first step.
      const ctx = await seed();
      for (let i = 0; i < 8; i += 1) {
        await commitFile(ctx, `n${i}`);
      }
      const { counted, reads } = withCountedObjectReads(ctx);

      // Act
      const error = await catchError(() => describeCmd(counted));

      // Assert — with ctx.deltaCache cleared before the Act phase, the empty
      // freeze still costs only 1 real read (resolving HEAD's own commit);
      // it never descends the 8-commit chain to look for names that don't
      // exist.
      expect(error.data).toMatchObject({ code: 'NO_NAMES' });
      expect(reads()).toBe(1);
    });
  });
});

describe('Given a repository with no work tree', () => {
  describe('When describe runs with the dirty option', () => {
    it('Then throws WORK_TREE_REQUIRED naming the describe dirty operation', async () => {
      // Arrange
      const seeded = await seed();
      await commitFile(seeded, 'c1');
      const ctx = asBareContext(seeded);

      // Act
      let caught: unknown;
      try {
        await describeCmd(ctx, undefined, { dirty: true });
      } catch (err) {
        caught = err;
      }

      // Assert
      expect(caught).toBeInstanceOf(TsgitError);
      expect((caught as TsgitError).data).toMatchObject({
        code: 'WORK_TREE_REQUIRED',
        operation: 'describe --dirty',
      });
    });
  });

  describe('When describe runs with the broken option and the always fallback', () => {
    it('Then it resolves and reports the tree dirty-broken instead of refusing', async () => {
      // Arrange
      const seeded = await seed();
      const committed = await commitFile(seeded, 'c1');
      const ctx = asBareContext(seeded);

      // Act
      const result = await describeCmd(ctx, undefined, { broken: true, always: true });

      // Assert — the always fallback names nothing and resolves the seeded
      // commit itself, with the broken tree reported dirty.
      expect(result.dirty).toBe(true);
      expect(result.tag).toBeUndefined();
      expect(result.name).toBe('');
      expect(result.oid).toBe(committed);
    });
  });
});

describe('Given a work tree with a corrupt index', () => {
  describe('When describe runs with the dirty option', () => {
    it('Then it propagates the index error instead of re-labelling it as its own', async () => {
      // Arrange — a corrupt (too-short) index makes `status` fail with
      // INVALID_INDEX_HEADER, a TsgitError whose code is NOT
      // WORK_TREE_REQUIRED; describe must let it propagate rather than
      // re-throw its own `describe --dirty` refusal.
      const ctx = await seed();
      await commitFile(ctx, 'c1');
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/index`, 'corrupt');

      // Act
      let caught: unknown;
      try {
        await describeCmd(ctx, undefined, { dirty: true });
      } catch (err) {
        caught = err;
      }

      // Assert
      expect(caught).toBeInstanceOf(TsgitError);
      expect((caught as TsgitError).data.code).toBe('INVALID_INDEX_HEADER');
    });
  });
});

describe('Given a stat-moved tracked file', () => {
  describe('When describe runs with the dirty option', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('Then the index is rewritten with the refreshed stat data', async () => {
      // Arrange
      vi.useFakeTimers({ toFake: ['Date'] });
      const base = 1_800_000_000_000;
      vi.setSystemTime(base);
      const ctx = await seed();
      await commitFile(ctx, 'c1');
      vi.setSystemTime(base + 5_000);
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/c1.txt`, 'c1\n');
      vi.setSystemTime(base + 7_000);
      const rename = vi.spyOn(ctx.fs, 'rename');

      // Act
      const sut = describeCmd;
      const result = await sut(ctx, undefined, { dirty: true, always: true });

      // Assert
      expect(result.dirty).toBe(false);
      expect(rename).toHaveBeenCalledWith(
        `${ctx.layout.gitDir}/index.lock`,
        `${ctx.layout.gitDir}/index`,
      );
    });
  });
});

describe.each([
  { variant: 'non-hex', object: 'z'.repeat(40) },
  { variant: 'truncated', object: 'abc' },
  { variant: 'absent', object: 'a'.repeat(40) },
  { variant: 'missing-ref', object: undefined },
])('Given a tag ref x naming a $variant object ahead of branch x', ({ object }) => {
  describe.each([{}, { always: true }])('When describe reads x with %o', (opts) => {
    it("Then it refuses DESCRIBE_NEITHER_COMMIT_NOR_BLOB { revision: 'x' } after warning the ambiguity", async () => {
      // Arrange
      const ctx = await seed();
      const head = await commitFile(ctx, 'c1');
      const warnings: string[] = [];
      const logged = {
        ...ctx,
        logger: { warn: (message: string) => void warnings.push(message) },
      };
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/heads/x`, `${head}\n`);
      const tagTarget =
        object === undefined
          ? 'b'.repeat(40)
          : await writeRawObjectBytes(
              ctx,
              'tag',
              new TextEncoder().encode(
                `object ${object}\ntype commit\ntag x\ntagger A <a@x> 1 +0000\n\nmsg\n`,
              ),
            );
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/tags/x`, `${tagTarget}\n`);
      const sut = describeCmd;

      // Act
      const error = await catchError(() => sut(logged, 'x', opts));

      // Assert
      expect(error.data).toMatchObject({
        code: 'DESCRIBE_NEITHER_COMMIT_NOR_BLOB',
        revision: 'x',
      });
      expect(warnings).toEqual(["refname 'x' is ambiguous."]);
    });
  });
});

describe('Given a name no ref or object carries', () => {
  describe('When describe reads it', () => {
    it('Then it refuses REF_NOT_FOUND { name }', async () => {
      // Arrange
      const ctx = await seed();
      await commitFile(ctx, 'c1');
      const sut = describeCmd;

      // Act
      const error = await catchError(() => sut(ctx, 'nowhere'));

      // Assert
      expect(error.data).toMatchObject({ code: 'REF_NOT_FOUND', name: 'nowhere' });
    });
  });
});

describe('Given a tag whose read fails without a code', () => {
  describe('When describe reads it', () => {
    it('Then the failure propagates', async () => {
      // Arrange
      const ctx = await seed();
      const head = await commitFile(ctx, 'c1');
      const tagId = await tagObjectRef(ctx, 'v1', head, 'commit', clock + 1);
      const failure = new Error('boom');
      const original = readObjectModule.readObject;
      vi.spyOn(readObjectModule, 'readObject').mockImplementation((c, id) =>
        id === tagId ? Promise.reject(failure) : original(c, id),
      );
      const sut = describeCmd;

      // Act
      const outcome = await sut(ctx, 'v1').catch((error: unknown) => error);

      // Assert
      expect(outcome).toBe(failure);
    });
  });
});

const tagOfTree = async (ctx: Context, tree: ObjectId): Promise<ObjectId> =>
  writeRawObjectBytes(
    ctx,
    'tag',
    new TextEncoder().encode(
      `object ${tree}\ntype tree\ntag tt\ntagger A <a@x> 1700000000 +0000\n\nmsg\n`,
    ),
  );

describe('Given a target that reads but is neither a commit nor a blob', () => {
  describe('When describe reads an annotated tag of a tree', () => {
    it("Then it refuses DESCRIBE_NEITHER_COMMIT_NOR_BLOB { revision: 'tt' }", async () => {
      // Arrange
      const ctx = await seed();
      const tag = await tagOfTree(ctx, await treeOf(ctx, await commitFile(ctx, 'c1')));
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/tags/tt`, `${tag}\n`);
      const sut = describeCmd;

      // Act
      const result = await sut(ctx, 'tt').catch((error: unknown) => (error as TsgitError).data);

      // Assert
      expect(result).toEqual({ code: 'DESCRIBE_NEITHER_COMMIT_NOR_BLOB', revision: 'tt' });
    });
  });

  describe('When describe reads a tree by its id', () => {
    it('Then it refuses DESCRIBE_NEITHER_COMMIT_NOR_BLOB naming the id', async () => {
      // Arrange
      const ctx = await seed();
      const tree = await treeOf(ctx, await commitFile(ctx, 'c1'));
      const sut = describeCmd;

      // Act
      const result = await sut(ctx, tree).catch((error: unknown) => (error as TsgitError).data);

      // Assert
      expect(result).toEqual({ code: 'DESCRIBE_NEITHER_COMMIT_NOR_BLOB', revision: tree });
    });
  });

  describe('When describe reads a full object id nothing holds', () => {
    it('Then it refuses DESCRIBE_NEITHER_COMMIT_NOR_BLOB naming the id', async () => {
      // Arrange
      const ctx = await seed();
      await commitFile(ctx, 'c1');
      const absent = 'a'.repeat(40);
      const sut = describeCmd;

      // Act
      const result = await sut(ctx, absent).catch((error: unknown) => (error as TsgitError).data);

      // Assert
      expect(result).toEqual({ code: 'DESCRIBE_NEITHER_COMMIT_NOR_BLOB', revision: absent });
    });
  });
});

const blobOf = async (ctx: Context, tree: ObjectId, name: string): Promise<ObjectId> => {
  const object = await readObject(ctx, tree);
  if (object.type !== 'tree') throw new Error(`expected a tree: ${tree}`);
  const entry = object.entries.find((candidate) => candidate.name === name);
  if (entry === undefined) throw new Error(`no entry ${name}`);
  return entry.id;
};

const tagOfBlob = async (ctx: Context, blob: ObjectId): Promise<ObjectId> =>
  writeRawObjectBytes(
    ctx,
    'tag',
    new TextEncoder().encode(
      `object ${blob}\ntype blob\ntag tb\ntagger A <a@x> 1700000000 +0000\n\nmsg\n`,
    ),
  );

describe('Given an annotated tag tb of a blob', () => {
  describe.each(['by its name', 'by its id'])('When describe reads the tag %s', (how) => {
    it('Then it refuses DESCRIBE_NEITHER_COMMIT_NOR_BLOB, the blob being behind a tag', async () => {
      // Arrange
      const ctx = await seed();
      const tree = await treeOf(ctx, await commitFile(ctx, 'c1'));
      const tag = await tagOfBlob(ctx, await blobOf(ctx, tree, 'c1.txt'));
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/tags/tb`, `${tag}\n`);
      const revision = how === 'by its name' ? 'tb' : tag;
      const sut = describeCmd;

      // Act
      const result = await sut(ctx, revision).catch((error: unknown) => (error as TsgitError).data);

      // Assert
      expect(result).toEqual({ code: 'DESCRIBE_NEITHER_COMMIT_NOR_BLOB', revision });
    });
  });
});
