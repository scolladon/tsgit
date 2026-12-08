import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { MemoryHookRunner } from '../../../../src/adapters/memory/memory-hook-runner.js';
import { add } from '../../../../src/application/commands/add.js';
import { branchCreate } from '../../../../src/application/commands/branch.js';
import { checkout } from '../../../../src/application/commands/checkout.js';
import { commit } from '../../../../src/application/commands/commit.js';
import { init } from '../../../../src/application/commands/init.js';
import * as revParseMod from '../../../../src/application/commands/rev-parse.js';
import { rm } from '../../../../src/application/commands/rm.js';
import { tagCreate } from '../../../../src/application/commands/tag.js';
import { __resetConfigCacheForTests } from '../../../../src/application/primitives/config-read.js';
import { indexEntryFromStat } from '../../../../src/application/primitives/internal/index-entry-from-stat.js';
import * as materializeTreeMod from '../../../../src/application/primitives/materialize-tree.js';
import * as objectStoreMod from '../../../../src/application/primitives/object-store.js';
import { readIndex } from '../../../../src/application/primitives/read-index.js';
import { readTree } from '../../../../src/application/primitives/read-tree.js';
import { readReflog } from '../../../../src/application/primitives/reflog-store.js';
import { updateConfigEntries } from '../../../../src/application/primitives/update-config.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import type { IndexEntry } from '../../../../src/domain/git-index/index.js';
import { pathspecNoMatch, TsgitError } from '../../../../src/domain/index.js';
import type {
  AuthorIdentity,
  FilePath,
  ObjectId,
  RefName,
} from '../../../../src/domain/objects/index.js';
import { FILE_MODE } from '../../../../src/domain/objects/index.js';
import type { Context } from '../../../../src/ports/context.js';
import { serializeIndexFixtureAsync } from '../primitives/fixtures.js';
import { snapshotFiles } from './fixtures.js';

const author: AuthorIdentity = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

const REF_PREFIX = 'ref: refs/heads/';

const refusalOf = async (run: () => Promise<unknown>): Promise<unknown> => {
  try {
    await run();
  } catch (err) {
    if (err instanceof TsgitError) return err.data;
    throw err;
  }
  return undefined;
};

const seedWithBranches = async () => {
  const ctx = createMemoryContext();
  await init(ctx);
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
  await add(ctx, ['a.txt']);
  const c = await commit(ctx, { message: 'first', author });
  await branchCreate(ctx, { name: 'feature' });
  return { ctx, commitId: c.id };
};

const seedSha256WithCommit = async () => {
  const ctx = createMemoryContext({ algorithm: 'sha256' });
  await init(ctx);
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
  await add(ctx, ['a.txt']);
  const c = await commit(ctx, { message: 'first', author });
  return { ctx, commitId: c.id };
};

describe('checkout', () => {
  describe('Given an existing branch', () => {
    describe('When checkout', () => {
      it('Then HEAD becomes symref to that branch', async () => {
        // Arrange
        const { ctx, commitId } = await seedWithBranches();

        // Act
        const result = await checkout(ctx, { rev: 'feature' });

        // Assert
        expect(result.branch).toBe('refs/heads/feature');
        expect(result.id).toBe(commitId);
        expect(result.detached).toBe(false);
        const head = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/HEAD`);
        expect(head).toBe('ref: refs/heads/feature\n');
      });
    });
  });

  describe('Given a 40-hex oid', () => {
    describe('When checkout', () => {
      it('Then HEAD becomes detached at that oid', async () => {
        // Arrange
        const { ctx, commitId } = await seedWithBranches();

        // Act
        const result = await checkout(ctx, { rev: commitId });

        // Assert
        expect(result.detached).toBe(true);
        expect(result.id).toBe(commitId);
        const head = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/HEAD`);
        expect(head).toBe(`${commitId}\n`);
      });
    });
  });

  describe('Given a branch two commits deep and an annotated tag on its tip', () => {
    const seedTwoDeep = async () => {
      const { ctx, commitId } = await seedWithBranches();
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'b');
      await add(ctx, ['a.txt']);
      const tip = await commit(ctx, { message: 'second', author });
      const configPath = `${ctx.layout.gitDir}/config`;
      const config = await ctx.fs.readUtf8(configPath);
      await ctx.fs.writeUtf8(
        configPath,
        `${config}[user]\n  name = Ada\n  email = ada@example.com\n`,
      );
      await tagCreate(ctx, { name: 'v1', message: 'v1' });
      return { ctx, first: commitId, tip: tip.id };
    };

    describe.each([
      ['an ancestor of HEAD', 'HEAD~1', 'first'],
      ['the parent of HEAD', 'HEAD^', 'first'],
      ['the tag peeled to its commit', 'v1^{commit}', 'tip'],
    ] as const)('When checkout %s', (_label, rev, expected) => {
      it('Then HEAD detaches at the commit it names, logged as typed', async () => {
        // Arrange
        const seeded = await seedTwoDeep();
        const headPath = `${seeded.ctx.layout.gitDir}/HEAD`;
        const from = (await seeded.ctx.fs.readUtf8(headPath)).slice(REF_PREFIX.length).trim();
        const sut = checkout;

        // Act
        const result = await sut(seeded.ctx, { rev });

        // Assert
        expect(result).toMatchObject({ detached: true, id: seeded[expected] });
        expect(await seeded.ctx.fs.readUtf8(headPath)).toBe(`${seeded[expected]}\n`);
        const log = await readReflog(seeded.ctx, 'HEAD' as RefName);
        expect(log.at(-1)?.message).toBe(`checkout: moving from ${from} to ${rev}`);
      });
    });
  });

  describe('Given a SHA-256 repository and a raw 64-hex oid', () => {
    describe('When checkout', () => {
      it('Then HEAD becomes detached at that oid, not treated as a branch name', async () => {
        // Arrange
        const { ctx, commitId } = await seedSha256WithCommit();
        expect(commitId).toHaveLength(64);

        // Act
        const result = await checkout(ctx, { rev: commitId });

        // Assert
        expect(result.detached).toBe(true);
        expect(result.id).toBe(commitId);
        const head = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/HEAD`);
        expect(head).toBe(`${commitId}\n`);
      });
    });
  });

  describe('Given a SHA-256 repository and an explicit detach request', () => {
    describe('When checkout is given a raw 64-hex oid as rev', () => {
      it('Then the oid resolves verbatim, without a ref lookup', async () => {
        // Arrange — `detach: true` bypasses the `opts.detach === true || isOid(...)`
        // short-circuit's regex operand entirely, isolating the oid fast path
        // inside `resolveSwitchOid` from the `detached` computation above it.
        const { ctx, commitId } = await seedSha256WithCommit();

        // Act
        const result = await checkout(ctx, { rev: commitId, detach: true });

        // Assert
        expect(result.detached).toBe(true);
        expect(result.id).toBe(commitId);
      });
    });
  });

  describe('Given a symbolic prior HEAD on a ref path shape that stresses the basename computation', () => {
    describe('When checkout', () => {
      it.each([
        {
          label: 'a ref outside refs/heads/, the label is the full object id HEAD names, as git',
          refPath: 'refs/remotes/origin/main',
          expected: undefined,
        },
        {
          label:
            'a nested branch under refs/heads/, the label keeps the full sub-path (prefix-strip, not basename)',
          refPath: 'refs/heads/topic/sub',
          expected: 'topic/sub',
        },
        {
          label: 'another ref outside refs/heads/, the label is the full object id HEAD names',
          refPath: 'refs/x/main',
          expected: undefined,
        },
      ])('Then $label', async ({ refPath, expected }) => {
        // Arrange — point HEAD at a loose ref of the given shape. The label
        // computation must strip only the refs/heads/ prefix and otherwise
        // fall back to the basename after the last slash; a valid symbolic
        // HEAD always begins refs/, so the slice is total.
        const { ctx, commitId } = await seedWithBranches();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/${refPath}`, `${commitId}\n`);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, `ref: ${refPath}\n`);
        const { readReflog } = await import(
          '../../../../src/application/primitives/reflog-store.js'
        );

        // Act
        await checkout(ctx, { rev: 'feature' });

        // Assert — the newest HEAD reflog entry records the move from the label.
        const headLog = await readReflog(ctx, 'HEAD' as RefName);
        expect(headLog[headLog.length - 1]?.message).toBe(
          `checkout: moving from ${expected ?? commitId} to feature`,
        );
      });
    });
  });

  describe('Given a detached prior HEAD', () => {
    describe('When checkout', () => {
      it('Then the reflog label is the full object id, as git writes it', async () => {
        // Arrange — detach HEAD onto the commit oid, then check out a branch.
        const { ctx, commitId } = await seedWithBranches();
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, `${commitId}\n`);
        const { readReflog } = await import(
          '../../../../src/application/primitives/reflog-store.js'
        );

        // Act
        await checkout(ctx, { rev: 'feature' });

        // Assert
        const headLog = await readReflog(ctx, 'HEAD' as RefName);
        expect(headLog[headLog.length - 1]?.message).toBe(
          `checkout: moving from ${commitId} to feature`,
        );
      });
    });
  });

  describe('Given a checkout that detaches HEAD onto an oid', () => {
    describe('When checkout', () => {
      it('Then the HEAD reflog records the move to the argument it was handed', async () => {
        // Arrange — prior HEAD is the symbolic `main`; git echoes the caller's
        // own start argument, abbreviated or not, never an abbreviation of
        // its own and never an empty message.
        const { ctx, commitId } = await seedWithBranches();
        const { readReflog } = await import(
          '../../../../src/application/primitives/reflog-store.js'
        );

        // Act
        await checkout(ctx, { rev: commitId });

        // Assert
        const headLog = await readReflog(ctx, 'HEAD' as RefName);
        expect(headLog[headLog.length - 1]?.message).toBe(
          `checkout: moving from main to ${commitId}`,
        );
      });
    });
  });

  describe('Given a non-existent branch', () => {
    describe('When checkout', () => {
      it('Then it refuses as an unmatched pathspec, as git does', async () => {
        // Arrange
        const { ctx } = await seedWithBranches();

        // Act
        let caught: unknown;
        try {
          await checkout(ctx, { rev: 'ghost' });
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('PATHSPEC_NO_MATCH');
      });
    });
  });

  describe('Given the currently-checked-out branch', () => {
    describe('When checkout', () => {
      it('Then HEAD remains a symref to the same branch (no-op-equivalent)', async () => {
        // Arrange
        const { ctx } = await seedWithBranches();

        // Act
        const result = await checkout(ctx, { rev: 'main' });

        // Assert
        expect(result.branch).toBe('refs/heads/main');
        expect(result.detached).toBe(false);
      });
    });
  });

  describe('Given detach=true with a branch name', () => {
    describe('When checkout', () => {
      it('Then HEAD is detached at the resolved oid', async () => {
        // Arrange
        const { ctx, commitId } = await seedWithBranches();

        // Act — branch name + detach should resolve to the oid AND detach.
        const result = await checkout(ctx, { rev: commitId, detach: true });

        // Assert
        expect(result.detached).toBe(true);
        expect(result.id).toBe(commitId);
      });
    });
  });

  describe('Given two commits with diverging file content', () => {
    describe('When checkout to the older commit', () => {
      it('Then working tree restores the older content', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/foo.txt`, 'v1');
        await add(ctx, ['foo.txt']);
        const c1 = await commit(ctx, { message: 'v1', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/foo.txt`, 'v2');
        await add(ctx, ['foo.txt']);
        await commit(ctx, { message: 'v2', author });

        // Act — checkout the first commit
        const result = await checkout(ctx, { rev: c1.id, force: true });

        // Assert — working tree now matches v1, and changedPaths reflects the update
        expect(result.detached).toBe(true);
        expect(result.changedPaths).toBeGreaterThanOrEqual(1);
        const bytes = await ctx.fs.read(`${ctx.layout.workDir}/foo.txt`);
        expect(new TextDecoder().decode(bytes)).toBe('v1');
      });
    });
  });

  describe('Given an index.lock already on disk AND a corrupted.git/index', () => {
    describe('When switch checkout', () => {
      it('Then throws RESOURCE_LOCKED (lock acquired BEFORE readIndex)', async () => {
        // Arrange — pre-acquire the index lock AND corrupt the index file.
        // The corrupted index would make readIndex throw an INVALID_INDEX_HEADER
        // error if the code ever runs readIndex before acquireIndexLock.
        // Discriminating between the two error codes pins the lock-first ordering.
        const { ctx } = await seedWithBranches();
        const lockPath = `${ctx.layout.gitDir}/index.lock`;
        const indexPath = `${ctx.layout.gitDir}/index`;
        await ctx.fs.write(indexPath, new Uint8Array([0x00, 0x00, 0x00, 0x00]));
        await ctx.fs.writeExclusive(lockPath, new Uint8Array());

        // Act
        let caught: unknown;
        try {
          await checkout(ctx, { rev: 'feature' });
        } catch (err) {
          caught = err;
        }

        // Assert — RESOURCE_LOCKED proves the lock acquire ran first; an
        // INVALID_INDEX_HEADER (or similar parse error) would prove readIndex
        // ran first.
        const data = (caught as { data?: { code?: string; resource?: string } })?.data;
        expect(data?.code).toBe('RESOURCE_LOCKED');
        expect(data?.resource).toBe('index');
      });
    });
  });

  describe('Given a switch-checkout that throws on a dirty collision', () => {
    describe('When checkout', () => {
      it('Then the index lock is released', async () => {
        // Regression — `switchBranch` acquires the index lock, then `materializeTree`
        // can throw (an untracked-file collision) BEFORE `lock.commit`. The `finally`
        // block must still release the lock, or the repository is left wedged.
        // Arrange — `feature` tracks `collide.txt`; `main` has an untracked file at
        // the same path.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/base.txt`, 'base');
        await add(ctx, ['base.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/collide.txt`, 'from-feature');
        await add(ctx, ['collide.txt']);
        await commit(ctx, { message: 'feature file', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/collide.txt`, 'untracked');

        // Act — the switch throws CHECKOUT_OVERWRITE_DIRTY from inside the lock.
        let caught: unknown;
        try {
          await checkout(ctx, { rev: 'feature' });
        } catch (err) {
          caught = err;
        }

        // Assert — it threw, and the `finally` released the index lock.
        expect((caught as TsgitError).data.code).toBe('CHECKOUT_OVERWRITE_DIRTY');
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/index.lock`)).toBe(false);
      });
    });
  });

  describe('Given an index.lock already on disk', () => {
    describe('When path-restore from HEAD', () => {
      it('Then throws RESOURCE_LOCKED (lock-first ordering for non-index source)', async () => {
        // Arrange
        const { ctx } = await seedWithBranches();
        const lockPath = `${ctx.layout.gitDir}/index.lock`;
        await ctx.fs.writeExclusive(lockPath, new Uint8Array());

        // Act
        let caught: unknown;
        try {
          await checkout(ctx, { paths: ['a.txt'], source: 'HEAD' });
        } catch (err) {
          caught = err;
        }

        // Assert
        const data = (caught as { data?: { code?: string; resource?: string } })?.data;
        expect(data?.code).toBe('RESOURCE_LOCKED');
        expect(data?.resource).toBe('index');
      });
    });
    describe('When path-restore from an explicit ObjectId source', () => {
      it('Then throws RESOURCE_LOCKED (lock-first for the ObjectId branch)', async () => {
        // Arrange — exercise the third branch of the source discriminator
        // (`ObjectId`). Without this test, a regression that routes the
        // ObjectId branch to UnderIndex would survive.
        const { ctx, commitId } = await seedWithBranches();
        const lockPath = `${ctx.layout.gitDir}/index.lock`;
        await ctx.fs.writeExclusive(lockPath, new Uint8Array());

        // Act
        let caught: unknown;
        try {
          await checkout(ctx, { paths: ['a.txt'], source: commitId });
        } catch (err) {
          caught = err;
        }

        // Assert
        const data = (caught as { data?: { code?: string; resource?: string } })?.data;
        expect(data?.code).toBe('RESOURCE_LOCKED');
        expect(data?.resource).toBe('index');
      });
    });
  });

  describe('Given a divergent index (file staged after commit)', () => {
    describe('When path-restore from source: index', () => {
      it('Then disk content matches the staged version (not HEAD)', async () => {
        // Arrange — commit 'v1', then overwrite + stage 'v2' without committing.
        // The index now records 'v2' while HEAD's tree records 'v1'. Path-restore
        // from `source: 'index'` must produce the STAGED 'v2', not HEAD's 'v1'.
        // This is the acceptance test.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'v1');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'commit v1', author });

        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'v2');
        await add(ctx, ['a.txt']);
        // Locally modify the working tree to a third version — the path-restore
        // should overwrite this with the STAGED 'v2'.
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'v3-dirty');

        // Capture HEAD's tree before the act so we can prove the synthesised
        // tree pointed at the STAGED blob, not HEAD's blob (the bug we fixed).
        const { readIndex } = await import('../../../../src/application/primitives/read-index.js');
        const stagedIndex = await readIndex(ctx);
        const stagedBlobId = stagedIndex.entries.find((e) => e.path === 'a.txt')?.id;
        expect(stagedBlobId).toBeDefined();

        // Act — default source is 'index'.
        const result = await checkout(ctx, { paths: ['a.txt'] });

        // Assert — file content reverts to the staged 'v2'.
        expect(result.changedPaths).toBe(1);
        const onDisk = await ctx.fs.readUtf8(`${ctx.layout.workDir}/a.txt`);
        expect(onDisk).toBe('v2');

        // Stronger assertion: prove the synthesised tree's a.txt entry has the
        // STAGED blob's id. Without this, the test could pass spuriously if
        // synthesis silently returned HEAD's tree and forceRewriteAll lucked
        // into rewriting the file from a different source.
        const { synthesizeTreeFromIndex } = await import(
          '../../../../src/application/primitives/synthesize-tree-from-index.js'
        );
        const synthesisedRoot = await synthesizeTreeFromIndex(ctx, stagedIndex.entries);
        const { readObject } = await import(
          '../../../../src/application/primitives/read-object.js'
        );
        const root = (await readObject(ctx, synthesisedRoot)) as {
          readonly type: string;
          readonly entries: ReadonlyArray<{ readonly name: string; readonly id: string }>;
        };
        const synthesisedAEntry = root.entries.find((e) => e.name === 'a.txt');
        expect(synthesisedAEntry?.id).toBe(stagedBlobId);
      });
    });
  });

  describe('Given an index.lock holding other bytes already on disk', () => {
    describe('When path-restore from the default (index) source', () => {
      it('Then refuses with RESOURCE_LOCKED and leaves the lock intact', async () => {
        // Arrange
        const { ctx } = await seedWithBranches();
        const lockPath = `${ctx.layout.gitDir}/index.lock`;
        const sentinel = new Uint8Array([0x53, 0x45, 0x4e, 0x54]); // "SENT"
        await ctx.fs.writeExclusive(lockPath, sentinel);

        // Act
        const sut = checkout;
        let caught: unknown;
        try {
          await sut(ctx, { paths: ['a.txt'] });
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('RESOURCE_LOCKED');
        expect(data).toMatchObject({ resource: 'index', path: lockPath });
        expect(Array.from(await ctx.fs.read(lockPath))).toEqual([0x53, 0x45, 0x4e, 0x54]);
      });
    });

    describe.each([
      ['a glob that matches nothing', 'nomatch*'],
      ['a literal that matches nothing', 'missing'],
    ])('When path-restore names %s', (_title, pathspec) => {
      it('Then it refuses with RESOURCE_LOCKED before naming the pathspec and keeps the lock', async () => {
        // Arrange
        const { ctx } = await seedWithBranches();
        const lockPath = `${ctx.layout.gitDir}/index.lock`;
        await ctx.fs.writeExclusive(lockPath, new Uint8Array([0x53, 0x45, 0x4e, 0x54]));
        const sut = checkout;

        // Act
        let caught: unknown;
        try {
          await sut(ctx, { paths: [pathspec] });
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data).toMatchObject({
          code: 'RESOURCE_LOCKED',
          resource: 'index',
          path: lockPath,
        });
        expect(Array.from(await ctx.fs.read(lockPath))).toEqual([0x53, 0x45, 0x4e, 0x54]);
      });
    });
  });
});

describe('checkout — mutation hardening', () => {
  describe('Given opts with rev key set to undefined', () => {
    describe('When checkout', () => {
      it('Then it stays on HEAD', async () => {
        // Arrange
        const { ctx, commitId } = await seedWithBranches();

        // Act
        const sut = checkout;
        const result = await sut(ctx, {
          rev: undefined,
        } as unknown as Parameters<typeof checkout>[1]);

        // Assert
        expect(result).toEqual({
          branch: 'refs/heads/main',
          id: commitId,
          detached: false,
          changedPaths: 0,
        });
      });
    });
  });

  describe('Given opts with rev undefined and paths', () => {
    describe('When checkout', () => {
      it('Then it restores the path', async () => {
        // Arrange
        const { ctx } = await seedWithBranches();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'edited');

        // Act
        const sut = checkout;
        await sut(ctx, {
          rev: undefined,
          paths: ['a.txt'],
        } as unknown as Parameters<typeof checkout>[1]);

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/a.txt`)).toBe('a');
      });
    });
  });

  describe('Given opts with paths key set to undefined', () => {
    describe('When checkout', () => {
      it('Then it is not path mode and stays on HEAD', async () => {
        // Arrange
        const { ctx, commitId } = await seedWithBranches();

        // Act
        const sut = checkout;
        const result = await sut(ctx, {
          paths: undefined,
        } as unknown as Parameters<typeof checkout>[1]);

        // Assert
        expect(result).toEqual({
          branch: 'refs/heads/main',
          id: commitId,
          detached: false,
          changedPaths: 0,
        });
      });
    });
  });

  describe('Given a non-hex branch name', () => {
    describe('When checkout', () => {
      it('Then it is resolved as a ref not as a raw oid', async () => {
        // Arrange — `feature` is not 40-hex; the L55 regex / L60 detach detector
        // must NOT classify it as a detached oid. A regex anchor mutation or a
        // ConditionalExpression→true would treat every rev as a raw oid and
        // produce a detached HEAD instead of a symref.
        const { ctx } = await seedWithBranches();

        // Act
        const result = await checkout(ctx, { rev: 'feature' });

        // Assert — symref, not detached.
        expect(result.detached).toBe(false);
        expect(result.branch).toBe('refs/heads/feature');
      });
    });
  });

  describe('Given a rev that narrowly fails to match the 40-hex oid pattern', () => {
    describe('When checkout', () => {
      it.each([
        {
          label: 'a 39-hex rev (one short) is treated as a ref name not a raw oid',
          rev: 'a'.repeat(39),
        },
        {
          label:
            'a rev with a trailing non-hex char after 40 hex is treated as a branch ref not a detached oid (kills the `$`-anchor drop)',
          rev: `${'a'.repeat(40)}z`,
        },
        {
          label:
            'a rev with a non-hex char before 40 hex is treated as a branch ref not a detached oid (kills the `^`-anchor drop)',
          rev: `z${'a'.repeat(40)}`,
        },
      ])('Then $label', async ({ rev }) => {
        // Arrange — none of these values match `/^[0-9a-f]{40}$/`, so
        // resolveSwitchOid must NOT treat them as raw oids; they fall through to
        // the (non-existent) branch lookup.
        const { ctx } = await seedWithBranches();

        // Act
        let caught: unknown;
        try {
          await checkout(ctx, { rev });
        } catch (err) {
          caught = err;
        }

        // Assert — resolved as a name nothing answers, not an oid path.
        expect(caught).toBeInstanceOf(TsgitError);
        expect((caught as TsgitError).data.code).toBe('PATHSPEC_NO_MATCH');
      });
    });
  });

  describe('Given detach=true with a full ref-path rev', () => {
    describe('When checkout', () => {
      it('Then the ref is resolved to its commit oid (L55 ref resolution path)', async () => {
        // Arrange — detach:true forces the detached branch (L63), and the rev
        // is a ref path, not a 40-hex oid. resolveSwitchOid must take the
        // L55-false path and resolveRef the ref into the commit oid. A
        // ConditionalExpression→true at L55 would skip resolveRef and return the
        // literal ref string as the oid; a regex anchor mutation could make the
        // ref string wrongly match and do the same.
        const { ctx, commitId } = await seedWithBranches();
        const refPath = 'refs/heads/feature';

        // Act
        const result = await checkout(ctx, { rev: refPath, detach: true });

        // Assert — HEAD detached at the RESOLVED commit oid, not the raw ref text.
        expect(result.detached).toBe(true);
        expect(result.id).toBe(commitId);
        expect(result.id).not.toBe(refPath);
        const head = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/HEAD`);
        expect(head).toBe(`${commitId}\n`);
      });
    });
  });

  describe('Given detach=false with a branch name', () => {
    describe('When checkout', () => {
      it('Then HEAD is a symref (detach flag honoured)', async () => {
        // Arrange — explicit detach:false must keep the symref behaviour. A
        // BooleanLiteral mutant on `opts.detach === true` (→false) or the
        // `=== true` comparison still yields non-detached here, but pairing this
        // with the detach=true test pins the boolean exactly.
        const { ctx } = await seedWithBranches();

        // Act
        const result = await checkout(ctx, { rev: 'feature', detach: false });

        // Assert
        expect(result.detached).toBe(false);
        expect(result.branch).toBe('refs/heads/feature');
      });
    });
  });

  describe('Given force omitted and a dirty working tree the checkout would overwrite', () => {
    describe('When switch checkout', () => {
      it('Then throws CHECKOUT_OVERWRITE_DIRTY (force defaults to false)', async () => {
        // Arrange — two commits diverging `foo.txt`. Detach onto the first
        // commit, then locally modify `foo.txt` so the working tree is dirty.
        // Checking out the second commit without `force` must hit the dirty-tree
        // guard. `force: opts.force ?? false` (L88) — a BooleanLiteral mutant
        // flipping the default to `true` would skip the guard and succeed.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/foo.txt`, 'v1');
        await add(ctx, ['foo.txt']);
        const c1 = await commit(ctx, { message: 'v1', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/foo.txt`, 'v2');
        await add(ctx, ['foo.txt']);
        const c2 = await commit(ctx, { message: 'v2', author });
        await checkout(ctx, { rev: c1.id, force: true });
        // Dirty the working tree without staging — the guard must catch this.
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/foo.txt`, 'locally-edited');

        // Act
        let caught: unknown;
        try {
          await checkout(ctx, { rev: c2.id });
        } catch (err) {
          caught = err;
        }

        // Assert — the dirty guard fired because force defaulted to false.
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('CHECKOUT_OVERWRITE_DIRTY');
        if (data.code === 'CHECKOUT_OVERWRITE_DIRTY') {
          expect(data.localChanges).toContain('foo.txt');
        }
      });
    });
  });

  describe('Given a switch checkout that only deletes files', () => {
    describe('When run', () => {
      it('Then the index commit still runs (deleted>0 operand of L90)', async () => {
        // Arrange — first commit has two files, second removes one. Checking out
        // the second commit from the first deletes `gone.txt`: written===0,
        // deleted===1. The L90 guard `written > 0 || deleted > 0` must commit on
        // the deleted operand alone. A LogicalOperator mutant (|| → &&) or
        // dropping the deleted operand would skip the commit and leave changedPaths
        // wrong.
        const { rm } = await import('../../../../src/application/commands/rm.js');
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/keep.txt`, 'k');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/gone.txt`, 'g');
        await add(ctx, ['keep.txt', 'gone.txt']);
        const both = await commit(ctx, { message: 'both', author });
        await rm(ctx, ['gone.txt']);
        const fewer = await commit(ctx, { message: 'fewer', author });

        // Re-stage both then check out the older 'both' commit to establish the
        // pre-transition baseline.
        await checkout(ctx, { rev: both.id, force: true });

        // Act — check out 'fewer' to force a deletion-only transition.
        const result = await checkout(ctx, { rev: fewer.id, force: true });

        // Assert — exactly one path changed (the deletion) and it was committed.
        expect(result.changedPaths).toBe(1);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/gone.txt`)).toBe(false);
        const { readIndex } = await import('../../../../src/application/primitives/read-index.js');
        const idx = await readIndex(ctx);
        expect(idx.entries.some((e) => e.path === 'gone.txt')).toBe(false);
      });
    });
  });

  describe('Given a switch checkout that only writes files', () => {
    describe('When run', () => {
      it('Then changedPaths equals the written count (L90 written operand + L104/L112 sum)', async () => {
        // Arrange — checkout a commit that ADDS a file: written>0, deleted===0.
        // Pins the `written > 0` operand and the `written + deleted` sum: an
        // ArithmeticOperator mutant (+ → -) would yield 0 instead of 1.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/base.txt`, 'b');
        await add(ctx, ['base.txt']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'origin-pt' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/extra.txt`, 'e');
        await add(ctx, ['extra.txt']);
        const withExtra = await commit(ctx, { message: 'with extra', author });

        // Detach onto origin-pt removing extra.txt to establish the baseline
        // before the write-only transition under test.
        await checkout(ctx, { rev: 'origin-pt', force: true });

        // Act — check out withExtra by oid (detached) so the result goes
        // through the L98 detached branch.
        const result = await checkout(ctx, { rev: withExtra.id, force: true });

        // Assert — exactly one write, sum is exactly 1 (not -1 or other), and the
        // index commit ran (the L90 guard fired on the written>0 operand; a
        // LogicalOperator || → && or written>0 → written<=0 mutant would skip the
        // commit and leave the index without extra.txt).
        expect(result.detached).toBe(true);
        expect(result.changedPaths).toBe(1);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/extra.txt`)).toBe(true);
        const { readIndex } = await import('../../../../src/application/primitives/read-index.js');
        const idx = await readIndex(ctx);
        expect(idx.entries.some((e) => e.path === 'extra.txt')).toBe(true);
      });
    });
  });

  describe('Given detach:true onto a ref name with a 40-hex PREFIX', () => {
    describe('When checkout', () => {
      it('Then resolveSwitchOid resolves it via resolveRef (L55 `^...{40}$` rejects the 41-char rev — kills the `$`-anchor drop)', async () => {
        // Arrange — a loose ref whose NAME is `<40 hex>z` (41 chars). The L55
        // regex `/^[0-9a-f]{40}$/` must NOT match (length 41 + trailing `z`), so
        // resolveSwitchOid resolves it via resolveRef into the real commit oid.
        // Dropping the `$` anchor (`/^[0-9a-f]{40}/`) matches the 40-hex PREFIX,
        // making resolveSwitchOid return the raw ref name as the oid — `result.id`
        // would then be the ref text, not the resolved commit.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        const c = await commit(ctx, { message: 'first', author });
        const hexPrefixRef = `${'a'.repeat(40)}z`; // 40 hex chars + non-hex `z`
        // Write the loose ref directly (resolveRef joins the name onto gitDir).
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/${hexPrefixRef}`, `${c.id}\n`);

        // Act — detach:true forces the detached branch; rev is the hex-prefix ref.
        const result = await checkout(ctx, { rev: hexPrefixRef, detach: true });

        // Assert — id is the RESOLVED commit oid, never the raw ref text.
        expect(result.detached).toBe(true);
        expect(result.id).toBe(c.id);
        expect(result.id).not.toBe(hexPrefixRef);
        const head = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/HEAD`);
        expect(head).toBe(`${c.id}\n`);
      });
    });
  });

  describe('Given detach:true onto a ref name with a 40-hex SUFFIX', () => {
    describe('When checkout', () => {
      it('Then resolveSwitchOid resolves it via resolveRef (L55 `^...{40}$` rejects the slashed rev — kills the `^`-anchor drop)', async () => {
        // Arrange — a branch literally named with 40 hex characters, so its full
        // ref path `refs/heads/<40 hex>` ENDS with a 40-hex run. The L55 regex
        // `/^[0-9a-f]{40}$/` must NOT match (the `refs/heads/` prefix breaks the
        // `^` anchor), so resolveSwitchOid resolves it via resolveRef. Dropping
        // the `^` anchor (`/[0-9a-f]{40}$/`) matches the 40-hex SUFFIX, making
        // resolveSwitchOid return the raw `refs/heads/<40 hex>` text as the oid.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        const c = await commit(ctx, { message: 'first', author });
        const hexBranch = 'b'.repeat(40); // branch name = 40 hex chars
        await branchCreate(ctx, { name: hexBranch });
        const fullRefPath = `refs/heads/${hexBranch}`;

        // Act — rev is the full ref path ending in a 40-hex run.
        const result = await checkout(ctx, { rev: fullRefPath, detach: true });

        // Assert — id is the RESOLVED commit oid, never the raw ref path text.
        expect(result.detached).toBe(true);
        expect(result.id).toBe(c.id);
        expect(result.id).not.toBe(fullRefPath);
        const head = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/HEAD`);
        expect(head).toBe(`${c.id}\n`);
      });
    });
  });

  describe('Given a non-detached switch that both writes and deletes files', () => {
    describe('When checkout', () => {
      it('Then changedPaths is written + deleted (L115 sum)', async () => {
        // Arrange — main ends on a commit with only `b.txt`; `feature` sits on a
        // commit with only `a.txt`. Switching main→feature WRITES `a.txt` and
        // DELETES `b.txt`: written===1, deleted===1. The non-detached return at
        // L115 sums them — an ArithmeticOperator `+`→`-` mutant would yield 0.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a-content');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'a-only', author });
        await branchCreate(ctx, { name: 'feature' });
        // Advance main: drop a.txt, add b.txt.
        const { rm } = await import('../../../../src/application/commands/rm.js');
        await rm(ctx, ['a.txt']);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b-content');
        await add(ctx, ['b.txt']);
        await commit(ctx, { message: 'b-only', author });

        // Act — non-detached switch back to feature (writes a.txt, deletes b.txt).
        const result = await checkout(ctx, { rev: 'feature', force: true });

        // Assert — symref branch (non-detached) and the exact sum 1 + 1 = 2.
        expect(result.detached).toBe(false);
        expect(result.branch).toBe('refs/heads/feature');
        expect(result.changedPaths).toBe(2);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/a.txt`)).toBe(true);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/b.txt`)).toBe(false);
      });
    });
  });

  describe('Given a locked path-restore whose index read fails', () => {
    describe('When checkout', () => {
      it('Then the index lock is released by the finally block (L226)', async () => {
        // Arrange — path-restore from HEAD takes the LOCKED branch:
        // acquireIndexLock creates `index.lock`, then readIndex runs inside the
        // try. Corrupt the index so readIndex throws AFTER the lock is held but
        // BEFORE lock.commit() — only the L226 `finally { await lock.release() }`
        // can then remove the lock. A BlockStatement→`{}` mutant on that finally
        // would leak `index.lock` on disk.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'baseline', author });
        // Corrupt the on-disk index: a 4-byte header readIndex rejects.
        await ctx.fs.write(`${ctx.layout.gitDir}/index`, new Uint8Array([0x00, 0x00, 0x00, 0x00]));
        const lockPath = `${ctx.layout.gitDir}/index.lock`;

        // Act — must throw (corrupt index), and the lock must be released.
        let caught: unknown;
        try {
          await checkout(ctx, { paths: ['a.txt'], source: 'HEAD' });
        } catch (err) {
          caught = err;
        }

        // Assert — the parse error surfaced AND the lock file is gone (released).
        expect(caught).toBeInstanceOf(TsgitError);
        expect(await ctx.fs.exists(lockPath)).toBe(false);
      });
    });
  });

  describe('Given empty paths array', () => {
    describe('When checkout', () => {
      it('Then the error names the paths option and the empty reason', async () => {
        // Arrange — pins the L128 string literals 'paths' and 'must not be empty'.
        const { ctx } = await seedWithBranches();

        // Act
        let caught: unknown;
        try {
          await checkout(ctx, { paths: [] });
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('INVALID_OPTION');
        if (data.code === 'INVALID_OPTION') {
          expect(data.option).toBe('paths');
          expect(data.reason).toBe('must not be empty');
        }
        expect((caught as TsgitError).message).toBe(
          'INVALID_OPTION: invalid option: paths — must not be empty',
        );
      });
    });
  });

  describe('Given a glob with no match on the index source', () => {
    describe('When path-restore', () => {
      it('Then it refuses PATHSPEC_NO_MATCH naming the glob', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.ts`, 'a');
        await add(ctx, ['a.ts']);
        await commit(ctx, { message: 'baseline', author });
        const sut = checkout;

        // Act
        const result = await refusalOf(() => sut(ctx, { paths: ['*.nomatch'] }));

        // Assert
        expect(result).toEqual(pathspecNoMatch('*.nomatch').data);
      });
    });
  });

  describe('Given several pathspecs that match nothing', () => {
    describe.each([
      ['two globs', ['n1*', 'n2*'], ['n1*', 'n2*']],
      ['a glob then a literal', ['n1*', 'missing'], ['n1*', 'missing']],
      ['a matching glob then an unmatched one', ['a*', 'n1*'], ['n1*']],
    ])('When path-restore names %s', (_title, paths, unmatched) => {
      it('Then it refuses naming the first and listing every unmatched one', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'baseline', author });
        const sut = checkout;

        // Act
        const result = await refusalOf(() => sut(ctx, { paths }));

        // Assert
        const [first, ...rest] = unmatched as [string, ...string[]];
        expect(result).toEqual(pathspecNoMatch(first, ...rest).data);
      });
    });
  });

  describe('Given a dirty file and a pathspec that matches nothing', () => {
    describe('When path-restore names both', () => {
      it('Then it refuses and leaves the dirty file and the index untouched', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/dirty.txt`, 'clean');
        await add(ctx, ['dirty.txt']);
        await commit(ctx, { message: 'baseline', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/dirty.txt`, 'dirty');
        const before = await ctx.fs.read(`${ctx.layout.gitDir}/index`);
        const sut = checkout;

        // Act
        const result = await refusalOf(() => sut(ctx, { paths: ['d*', 'nomatch*'] }));

        // Assert
        expect(result).toEqual(pathspecNoMatch('nomatch*').data);
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/dirty.txt`)).toBe('dirty');
        expect(Array.from(await ctx.fs.read(`${ctx.layout.gitDir}/index`))).toEqual(
          Array.from(before),
        );
      });
    });
  });

  describe('Given a file staged but absent from HEAD', () => {
    describe('When path-restore from HEAD names it by glob', () => {
      it('Then the tree is the universe: it refuses and the index is unchanged', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'baseline', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/new.txt`, 'n');
        await add(ctx, ['new.txt']);
        const before = await ctx.fs.read(`${ctx.layout.gitDir}/index`);
        const sut = checkout;

        // Act
        const result = await refusalOf(() => sut(ctx, { paths: ['new*'], source: 'HEAD' }));

        // Assert
        expect(result).toEqual(pathspecNoMatch('new*').data);
        expect(Array.from(await ctx.fs.read(`${ctx.layout.gitDir}/index`))).toEqual(
          Array.from(before),
        );
      });
    });
  });

  describe('Given a zero-match glob from HEAD AND a corrupted index', () => {
    describe('When path-restore', () => {
      it('Then it refuses with the index read error and leaves no index.lock', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.ts`, 'a');
        await add(ctx, ['a.ts']);
        await commit(ctx, { message: 'baseline', author });
        await ctx.fs.write(`${ctx.layout.gitDir}/index`, new Uint8Array([0, 0, 0, 0]));
        const sut = checkout;

        // Act
        let caught: unknown;
        try {
          await sut(ctx, { paths: ['*.nomatch'], source: 'HEAD' });
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as TsgitError).data.code).toBe('INVALID_INDEX_HEADER');
        expect((caught as TsgitError).message).toMatch(/shorter than/);
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/index.lock`)).toBe(false);
      });
    });
  });

  describe('Given a successful path-restore from index', () => {
    describe('When run', () => {
      it('Then result.detached is false (L168 boolean) and changedPaths sums written+deleted (L169)', async () => {
        // Arrange — stage a file then locally modify it; path-restore from index
        // rewrites exactly one path. Pins L168 detached:false and the L169
        // written+deleted sum (ArithmeticOperator + → - would give 0 or negative).
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'staged');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'c', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'dirty');

        // Act
        const result = await checkout(ctx, { paths: ['a.txt'] });

        // Assert
        expect(result.detached).toBe(false);
        expect(result.changedPaths).toBe(1);
      });
    });
  });

  describe('Given a path-restore from HEAD that rewrites a file', () => {
    describe('When run', () => {
      it('Then the index is committed with HEADs blob id (L215 written>0 guard + L219 commit block)', async () => {
        // Arrange — commit `h.txt`, then stage a divergent version so the index
        // records a DIFFERENT blob id than HEAD. Path-restore from HEAD goes
        // through the locked path: the L215 `result.written > 0` guard and the
        // L219 `lock.commit` block must run so the index ends up recording
        // HEAD's blob id. A ConditionalExpression→false or EqualityOperator
        // (> → <=) mutant skips the commit, leaving the index on the staged blob.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/h.txt`, 'head-version');
        await add(ctx, ['h.txt']);
        await commit(ctx, { message: 'c', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/h.txt`, 'staged-version');
        await add(ctx, ['h.txt']);

        // Capture HEAD's blob id and the (different) staged blob id.
        const { readIndex } = await import('../../../../src/application/primitives/read-index.js');
        const { resolveRef } = await import(
          '../../../../src/application/primitives/resolve-ref.js'
        );
        const { readTree } = await import('../../../../src/application/primitives/read-tree.js');
        const headOid = await resolveRef(ctx, 'HEAD');
        const headTree = await readTree(ctx, headOid);
        const headBlobId = headTree.entries.find((e) => e.name === 'h.txt')?.id;
        const stagedBlobId = (await readIndex(ctx)).entries.find((e) => e.path === 'h.txt')?.id;
        expect(headBlobId).toBeDefined();
        expect(stagedBlobId).not.toBe(headBlobId);

        // Act
        const result = await checkout(ctx, { paths: ['h.txt'], source: 'HEAD' });

        // Assert — disk reverts AND the index commit recorded HEAD's blob id.
        expect(result.changedPaths).toBe(1);
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/h.txt`)).toBe('head-version');
        const committedIndex = await readIndex(ctx);
        expect(committedIndex.entries.find((e) => e.path === 'h.txt')?.id).toBe(headBlobId);
      });
    });
  });

  describe('Given a path-restore from HEAD over a nested tree', () => {
    describe('When run', () => {
      it('Then the nested file is restored from HEAD', async () => {
        // Arrange — commit a file inside a subdirectory, then locally modify it.
        // Exercises enumerateSourcePaths over a tree containing a DIRECTORY entry
        // (L246) — directory entries are filtered out of the path universe.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/dir/nested.txt`, 'nested-head');
        await add(ctx, ['dir/nested.txt']);
        await commit(ctx, { message: 'c', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/dir/nested.txt`, 'dirty');

        // Act
        const result = await checkout(ctx, { paths: ['dir/nested.txt'], source: 'HEAD' });

        // Assert
        expect(result.changedPaths).toBe(1);
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/dir/nested.txt`)).toBe('nested-head');
      });
    });
  });

  describe('Given both rev and paths', () => {
    describe('When checkout', () => {
      it('Then the error names the paths option and the combine reason (L259 literals)', async () => {
        // Arrange — pins the L259 string literals 'paths' and
        // 'cannot be combined with rev'.
        const { ctx } = await seedWithBranches();

        // Act
        let caught: unknown;
        try {
          await checkout(ctx, {
            rev: 'main',
            paths: ['a.txt'],
          } as unknown as Parameters<typeof checkout>[1]);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('INVALID_OPTION');
        if (data.code === 'INVALID_OPTION') {
          expect(data.option).toBe('paths');
          expect(data.reason).toBe('cannot be combined with rev');
        }
        expect((caught as TsgitError).message).toBe(
          'INVALID_OPTION: invalid option: paths — cannot be combined with rev',
        );
      });
    });
  });

  describe('Given neither rev nor paths', () => {
    describe('When checkout', () => {
      it('Then it stays on HEAD and adds no HEAD reflog entry', async () => {
        // Arrange
        const { ctx, commitId } = await seedWithBranches();
        const before = (await readReflog(ctx, 'HEAD' as RefName)).length;

        // Act
        const result = await checkout(ctx, {} as unknown as Parameters<typeof checkout>[1]);

        // Assert
        expect(result).toEqual({
          branch: 'refs/heads/main',
          id: commitId,
          detached: false,
          changedPaths: 0,
        });
        expect((await readReflog(ctx, 'HEAD' as RefName)).length).toBe(before);
      });
    });
  });

  describe('Given a bare repository', () => {
    describe('When checkout', () => {
      it('Then throws WORK_TREE_REQUIRED naming the checkout operation', async () => {
        // Arrange — a bare repo: the refusal names the operation as 'checkout'.
        const ctx0 = createMemoryContext();
        await init(ctx0);
        const ctx = asBareContext(ctx0);

        // Act
        let caught: unknown;
        try {
          await checkout(ctx, { rev: 'main' });
        } catch (err) {
          caught = err;
        }

        // Assert
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('WORK_TREE_REQUIRED');
        if (data.code === 'WORK_TREE_REQUIRED') {
          expect(data.operation).toBe('checkout');
        }
        expect((caught as TsgitError).message).toBe(
          'WORK_TREE_REQUIRED: operation requires a working tree: checkout',
        );
      });
    });
  });
});

describe('checkout — sparse checkout', () => {
  // Two branches `main` / `feature`, both holding `src/a.txt` + `docs/b.txt`,
  // BOTH on disk and recorded as normal (non-skip-worktree) index entries.
  // Sparse is then flipped on by writing `.git/info/sparse-checkout` and the
  // `core` config directly — so the index entries stay normal and the branch
  // switch itself must apply the matcher (rather than inheriting an already
  // materialised sparse state).
  const seedRepoOnTwoBranches = async () => {
    const ctx = createMemoryContext();
    await init(ctx);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/src/a.txt`, 'a');
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/docs/b.txt`, 'b');
    await add(ctx, ['src/a.txt', 'docs/b.txt']);
    await commit(ctx, { message: 'first', author });
    await branchCreate(ctx, { name: 'feature' });
    return ctx;
  };

  const enableSparseSrcOnly = async (ctx: ReturnType<typeof createMemoryContext>) => {
    const { updateCoreConfig } = await import(
      '../../../../src/application/primitives/update-config.js'
    );
    await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`, '/*\n!/*/\n/src/\n');
    await updateCoreConfig(ctx, { sparseCheckout: 'true', sparseCheckoutCone: 'true' });
  };

  describe('Given a sparse repo with normal index entries', () => {
    describe('When checkout switches branch', () => {
      it('Then only in-pattern files are materialised and excluded entries become skip-worktree', async () => {
        // Arrange — make the repo sparse AFTER the commit; `docs/b.txt` is still a
        // normal index entry and present on disk. The branch switch must apply the
        // matcher: drop `docs/b.txt` from disk and flag it skip-worktree.
        const ctx = await seedRepoOnTwoBranches();
        await enableSparseSrcOnly(ctx);

        // Act
        const result = await checkout(ctx, { rev: 'feature' });

        // Assert — in-pattern file present, excluded file removed from disk.
        expect(result.branch).toBe('refs/heads/feature');
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/src/a.txt`)).toBe(true);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/docs/b.txt`)).toBe(false);
        // The new index keeps every path; `docs/b.txt` is now skip-worktree.
        const { readIndex } = await import('../../../../src/application/primitives/read-index.js');
        const idx = await readIndex(ctx);
        expect(idx.entries.find((e) => e.path === 'src/a.txt')?.flags.skipWorktree).toBe(false);
        expect(idx.entries.find((e) => e.path === 'docs/b.txt')?.flags.skipWorktree).toBe(true);
      });
    });
  });

  describe('Given a NON-sparse repo', () => {
    describe('When checkout switches branch', () => {
      it('Then every tracked file is materialised (sparse threading is inert)', async () => {
        // Arrange — no sparse config: `loadSparseMatcher` returns undefined, so the
        // `materializeTree` call must behave byte-for-byte as before this slice.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/src/a.txt`, 'a');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/docs/b.txt`, 'b');
        await add(ctx, ['src/a.txt', 'docs/b.txt']);
        await commit(ctx, { message: 'first', author });
        await branchCreate(ctx, { name: 'feature' });

        // Act
        const result = await checkout(ctx, { rev: 'feature' });

        // Assert — both files on disk, no skip-worktree entry.
        expect(result.branch).toBe('refs/heads/feature');
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/src/a.txt`)).toBe(true);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/docs/b.txt`)).toBe(true);
        const { readIndex } = await import('../../../../src/application/primitives/read-index.js');
        const idx = await readIndex(ctx);
        expect(idx.entries.every((e) => e.flags.skipWorktree === false)).toBe(true);
      });
    });
  });

  describe('Given a sparse repo', () => {
    describe('When checkout switches to a branch where only an excluded file differs', () => {
      it('Then the index records the new branch excluded id', async () => {
        // Regression — a sparse branch switch whose in-pattern files are identical
        // but whose excluded file differs has written=0 AND deleted=0. The index
        // commit must still run: guarding it on those counts would leave the prior
        // branch's stale excluded id, and the next commit would serialise it wrong.
        // Arrange — `main` and `feature` share `src/a.txt`; only `docs/b.txt` differs.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/src/a.txt`, 'a');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/docs/b.txt`, 'b');
        await add(ctx, ['src/a.txt', 'docs/b.txt']);
        await commit(ctx, { message: 'first', author });
        await branchCreate(ctx, { name: 'feature' });
        await checkout(ctx, { rev: 'feature' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/docs/b.txt`, 'b-on-feature');
        await add(ctx, ['docs/b.txt']);
        await commit(ctx, { message: 'feature edit', author });
        const { readIndex } = await import('../../../../src/application/primitives/read-index.js');
        const featureDocsId = (await readIndex(ctx)).entries.find(
          (e) => e.path === 'docs/b.txt',
        )?.id;
        await checkout(ctx, { rev: 'main' });
        const { sparseCheckoutSet } = await import(
          '../../../../src/application/commands/sparse-checkout.js'
        );
        await sparseCheckoutSet(ctx, { patterns: ['src'], cone: true });
        const mainDocsId = (await readIndex(ctx)).entries.find((e) => e.path === 'docs/b.txt')?.id;

        // Act — switch to feature: in-pattern `src/a.txt` is byte-identical, so
        // written=0; `docs/b.txt` is excluded and already absent, so deleted=0.
        await checkout(ctx, { rev: 'feature' });

        // Assert — the excluded entry now carries feature's id, not main's stale one.
        const docsEntry = (await readIndex(ctx)).entries.find((e) => e.path === 'docs/b.txt');
        expect(docsEntry?.flags.skipWorktree).toBe(true);
        expect(docsEntry?.id).toBe(featureDocsId);
        expect(docsEntry?.id).not.toBe(mainDocsId);
      });
    });
  });

  describe('Given an edited skip-worktree file that the target deletes', () => {
    const seedHidden = async (patterns: string) => {
      const ctx = await seedRepoOnTwoBranches();
      await checkout(ctx, { rev: 'feature' });
      await rm(ctx, ['docs/b.txt']);
      await commit(ctx, { message: 'on-feature', author });
      await enableSparseSrcOnly(ctx);
      await checkout(ctx, { rev: 'main' });
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/info/sparse-checkout`, patterns);
      await updateConfigEntries(ctx, [
        { section: 'sparse', key: 'expectFilesOutsideOfPatterns', value: 'true' },
      ]);
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/docs/b.txt`, 'edited');
      return ctx;
    };

    const OUTSIDE = '/*\n!/*/\n/src/\n';
    const INSIDE = `${OUTSIDE}/docs/\n`;

    describe('When checkout switches to the target and the patterns hide the file', () => {
      it('Then the file is deleted', async () => {
        // Arrange
        const ctx = await seedHidden(OUTSIDE);
        const sut = checkout;

        // Act
        await sut(ctx, { rev: 'feature' });

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/docs/b.txt`)).toBe(false);
        expect((await readIndex(ctx)).entries.map((e) => e.path)).toEqual(['src/a.txt']);
      });
    });

    describe.each([
      { label: 'is forced', patterns: OUTSIDE, options: { force: true } },
      { label: 'finds the patterns select the file', patterns: INSIDE, options: {} },
    ])('When checkout switches to the target and $label', ({ patterns, options }) => {
      it('Then the edit stays and the path leaves the index', async () => {
        // Arrange
        const ctx = await seedHidden(patterns);
        const sut = checkout;

        // Act
        await sut(ctx, { rev: 'feature', ...options });

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/docs/b.txt`)).toBe('edited');
        expect((await readIndex(ctx)).entries.map((e) => e.path)).toEqual(['src/a.txt']);
      });
    });
  });
});

import { asBareContext, recordingProgress, withProgress } from './fixtures.js';

describe('checkout — progress reporting', () => {
  const seedWithBranch = async () => {
    const ctx = createMemoryContext();
    await init(ctx);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
    await add(ctx, ['a.txt']);
    await commit(ctx, { message: 'first', author });
    await branchCreate(ctx, { name: 'feature' });
    return ctx;
  };

  describe('Given a successful checkout', () => {
    describe('When run', () => {
      it("Then start fires before end with op === 'checkout:materialize'", async () => {
        // Arrange
        const ctx = await seedWithBranch();
        const { reporter, events } = recordingProgress();

        // Act
        await checkout(withProgress(ctx, reporter), { rev: 'feature' });

        // Assert
        expect(events[0]).toEqual({ kind: 'start', op: 'checkout:materialize' });
        expect(events[events.length - 1]).toEqual({ kind: 'end', op: 'checkout:materialize' });
      });
    });
  });

  describe('Given a glob pathspec restoring from HEAD', () => {
    describe('When checkout', () => {
      it('Then only matching paths are restored', async () => {
        // Arrange — stage two files + commit them, then locally modify both.
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.ts`, 'a-original');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.md`, 'b-original');
        await add(ctx, ['a.ts', 'b.md']);
        await commit(ctx, { message: 'baseline', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.ts`, 'a-modified');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.md`, 'b-modified');

        // Act — restore only `*.ts`.
        const result = await checkout(ctx, { paths: ['*.ts'], source: 'HEAD' });

        // Assert — a.ts reverts, b.md stays modified.
        expect(result.changedPaths).toBe(1);
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/a.ts`)).toBe('a-original');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/b.md`)).toBe('b-modified');
      });
    });
  });

  describe('Given a glob pathspec with no match', () => {
    describe('When checkout', () => {
      it('Then it refuses PATHSPEC_NO_MATCH naming the glob', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.ts`, 'a');
        await add(ctx, ['a.ts']);
        await commit(ctx, { message: 'baseline', author });
        const sut = checkout;

        // Act
        const result = await refusalOf(() => sut(ctx, { paths: ['*.nope'], source: 'HEAD' }));

        // Assert
        expect(result).toEqual(pathspecNoMatch('*.nope').data);
      });
    });
  });

  describe('Given a literal pathspec with no match', () => {
    describe('When checkout', () => {
      it('Then throws PATHSPEC_NO_MATCH', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.ts`, 'a');
        await add(ctx, ['a.ts']);
        await commit(ctx, { message: 'baseline', author });

        // Act
        let caught: unknown;
        try {
          await checkout(ctx, { paths: ['nope.txt'], source: 'HEAD' });
        } catch (err) {
          caught = err;
        }

        // Assert — pin the pattern field so a mutant that drops the
        // missing-literal into the error payload is killed.
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('PATHSPEC_NO_MATCH');
        if (data.code === 'PATHSPEC_NO_MATCH') {
          expect(data.pattern).toBe('nope.txt');
        }
      });
    });
  });

  describe('Given a pathspec with glob + negation', () => {
    describe('When checkout', () => {
      it('Then negated paths are excluded', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.ts`, 'a-original');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.test.ts`, 'test-original');
        await add(ctx, ['a.ts', 'a.test.ts']);
        await commit(ctx, { message: 'baseline', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.ts`, 'a-modified');
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.test.ts`, 'test-modified');

        // Act — restore *.ts but exclude *.test.ts.
        await checkout(ctx, { paths: ['*.ts', '!*.test.ts'], source: 'HEAD' });

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/a.ts`)).toBe('a-original');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/a.test.ts`)).toBe('test-modified');
      });
    });
  });

  describe('Given a checkout that throws (unknown branch)', () => {
    describe('When run', () => {
      it('Then end still fires', async () => {
        // Arrange
        const ctx = await seedWithBranch();
        const { reporter, events } = recordingProgress();

        // Act
        try {
          await checkout(withProgress(ctx, reporter), { rev: 'does-not-exist' });
        } catch {
          // expected
        }

        const startCount = events.filter((e) => e.kind === 'start').length;
        const endCount = events.filter((e) => e.kind === 'end').length;
        // Assert
        expect(endCount).toBe(startCount);
      });
    });
  });
});

describe('checkout — post-checkout hook', () => {
  /** Seed two branches whose tips differ: main at A, feature at B (A's child). */
  const seedTwoTips = async (runner: MemoryHookRunner) => {
    const ctx = createMemoryContext({ hooks: runner });
    await init(ctx);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
    await add(ctx, ['a.txt']);
    const a = await commit(ctx, { message: 'first', author });
    await branchCreate(ctx, { name: 'feature' });
    await checkout(ctx, { rev: 'feature' });
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b.txt`, 'b');
    await add(ctx, ['b.txt']);
    const b = await commit(ctx, { message: 'second', author });
    await checkout(ctx, { rev: 'main' });
    return { ctx, a: a.id, b: b.id };
  };

  /** post-checkout invocations recorded after the given call-log index. */
  const postCheckoutSince = (runner: MemoryHookRunner, since: number) =>
    runner.calls.slice(since).filter((call) => call.name === 'post-checkout');

  describe('Given a branch switch', () => {
    describe('When checkout switches branches', () => {
      it('Then post-checkout fires with prev/new HEAD and the branch flag', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const { ctx, a, b } = await seedTwoTips(runner);
        const before = runner.calls.length;

        // Act
        await checkout(ctx, { rev: 'feature' });

        // Assert
        const post = postCheckoutSince(runner, before);
        expect(post).toHaveLength(1);
        expect(post[0]?.args).toEqual([a, b, '1']);
      });
    });
  });

  describe('Given a detached checkout', () => {
    describe('When checkout detaches at an oid', () => {
      it('Then post-checkout fires with the branch flag', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const { ctx, a, b } = await seedTwoTips(runner);
        const before = runner.calls.length;

        // Act
        await checkout(ctx, { rev: b, detach: true });

        // Assert
        const post = postCheckoutSince(runner, before);
        expect(post).toHaveLength(1);
        expect(post[0]?.args).toEqual([a, b, '1']);
      });
    });
  });

  describe('Given a path restore', () => {
    describe('When checkout restores a path', () => {
      it('Then post-checkout fires with equal prev/new HEAD and the file flag', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = createMemoryContext({ hooks: runner });
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        const c = await commit(ctx, { message: 'first', author });
        const before = runner.calls.length;

        // Act
        await checkout(ctx, { paths: ['a.txt'] });

        // Assert — HEAD does not move, so prev == new; flag is the file flag.
        const post = postCheckoutSince(runner, before);
        expect(post).toHaveLength(1);
        expect(post[0]?.args).toEqual([c.id, c.id, '0']);
      });
    });
  });

  describe.each([
    { algorithm: 'sha1' as const, width: 40 },
    { algorithm: 'sha256' as const, width: 64 },
  ])('Given an unborn branch with a staged file ($algorithm)', ({ algorithm, width }) => {
    describe('When checkout restores the modified path from the index', () => {
      it('Then the file is restored, the result id is the null oid and post-checkout gets it twice', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = createMemoryContext({ hooks: runner, algorithm });
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f`, 'a');
        await add(ctx, ['f']);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f`, 'b');
        const nullOid = '0'.repeat(width);

        // Act
        const result = await checkout(ctx, { paths: ['f'] });

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f`)).toBe('a');
        expect(result.id).toBe(nullOid);
        expect(postCheckoutSince(runner, 0).map((call) => call.args)).toEqual([
          [nullOid, nullOid, '0'],
        ]);
      });
    });
  });

  describe.each([
    { algorithm: 'sha1' as const, width: 40 },
    { algorithm: 'sha256' as const, width: 64 },
  ])('Given an orphan HEAD over a commit-backed main ($algorithm)', ({ algorithm, width }) => {
    describe('When checkout switches to main', () => {
      it('Then HEAD attaches, the reflog old id and the hook first argument are the null oid', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = createMemoryContext({ hooks: runner, algorithm });
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f`, 'a');
        await add(ctx, ['f']);
        const c = await commit(ctx, { message: 'first', author });
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, `${REF_PREFIX}o\n`);
        const nullOid = '0'.repeat(width);
        const before = runner.calls.length;
        const sut = checkout;

        // Act
        const result = await sut(ctx, { rev: 'main' });

        // Assert
        expect(result).toEqual({
          branch: 'refs/heads/main',
          id: c.id,
          detached: false,
          changedPaths: 0,
        });
        expect(postCheckoutSince(runner, before).map((call) => call.args)).toEqual([
          [nullOid, c.id, '1'],
        ]);
        const last = (await readReflog(ctx, 'HEAD' as RefName)).at(-1);
        expect(last).toMatchObject({
          oldId: nullOid,
          newId: c.id,
          message: 'checkout: moving from o to main',
        });
      });
    });
  });

  describe('Given a path restore whose glob matches nothing', () => {
    describe('When checkout refuses', () => {
      it('Then post-checkout does not fire', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = createMemoryContext({ hooks: runner });
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
        await add(ctx, ['a.txt']);
        await commit(ctx, { message: 'first', author });
        const before = runner.calls.length;

        // Act
        const refusal = await refusalOf(() => checkout(ctx, { paths: ['*.nomatch'] }));

        // Assert
        expect(refusal).toEqual(pathspecNoMatch('*.nomatch').data);
        expect(postCheckoutSince(runner, before)).toHaveLength(0);
      });
    });
  });

  describe('Given a post-checkout hook that exits non-zero', () => {
    describe('When checkout switches branches', () => {
      it('Then the checkout result still returns (informational hook)', async () => {
        // Arrange
        const runner = new MemoryHookRunner({
          'post-checkout': { kind: 'ran', exitCode: 1, stdout: '', stderr: 'noisy' },
        });
        const { ctx } = await seedTwoTips(runner);

        // Act
        const result = await checkout(ctx, { rev: 'feature' });

        // Assert
        expect(result.branch).toBe('refs/heads/feature');
      });
    });
  });
});

describe('Given an alternate that fails to load', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('When checkout switches from an attached HEAD', () => {
    it('Then the every-source gate is not consulted', async () => {
      // Arrange
      const { ctx } = await seedWithBranches();
      const gate = vi.spyOn(objectStoreMod, 'assertEverySourceLoadable');
      const sut = checkout;

      // Act
      await sut(ctx, { rev: 'feature' });

      // Assert
      expect(gate).not.toHaveBeenCalled();
    });
  });

  describe('When checkout switches from a detached HEAD', () => {
    it('Then it rejects with the gate error and leaves HEAD and the worktree untouched', async () => {
      // Arrange
      const { ctx, commitId } = await seedWithBranches();
      await checkout(ctx, { rev: commitId });
      const before = await snapshotFiles(ctx);
      const loadError = new Error('source cannot load');
      vi.spyOn(objectStoreMod, 'assertEverySourceLoadable').mockRejectedValue(loadError);
      const sut = checkout;

      // Act
      const attempt = sut(ctx, { rev: 'main' });

      // Assert
      await expect(attempt).rejects.toBe(loadError);
      expect(await snapshotFiles(ctx)).toEqual(before);
    });
  });
});

/** `other` and the tags hold `a.txt = 'a'` (`vt` tags the tree); `main` has moved on to `'b'`. */
const seedWithOlderBranch = async () => {
  const ctx = createMemoryContext();
  await init(ctx);
  const config = `${ctx.layout.gitDir}/config`;
  await ctx.fs.writeUtf8(
    config,
    `${await ctx.fs.readUtf8(config)}[user]\n  name = Ada\n  email = ada@example.com\n`,
  );
  __resetConfigCacheForTests();
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'a');
  await add(ctx, ['a.txt']);
  const older = await commit(ctx, { message: 'first', author });
  await branchCreate(ctx, { name: 'other' });
  await tagCreate(ctx, { name: 'v1' });
  await tagCreate(ctx, { name: 'v2', message: 'annotated' });
  const olderTree = (await readTree(ctx, older.id)).id;
  const treeTag = await tagCreate(ctx, { name: 'vt', target: olderTree, message: 'tree' });
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'b');
  await add(ctx, ['a.txt']);
  const newer = await commit(ctx, { message: 'second', author });
  return { ctx, older: older.id, newer: newer.id, olderTree, treeTag: treeTag.id };
};

describe('Given a path restore whose source is a revision', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe.each([
    { label: 'a branch name', source: () => 'other' },
    { label: 'a tag name', source: () => 'v1' },
    { label: 'a revision expression', source: () => 'HEAD~1' },
    { label: 'an abbreviated object id', source: (older: string) => older.slice(0, 10) },
    { label: 'a tree id', source: (_older: string, tree: string) => tree },
  ])('When the path is restored from $label', ({ source }) => {
    it('Then the work tree and the index hold the source revision content', async () => {
      // Arrange
      const { ctx, older, olderTree } = await seedWithOlderBranch();
      const sut = checkout;

      // Act
      await sut(ctx, { paths: ['a.txt'], source: source(older, olderTree) });

      // Assert
      expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/a.txt`)).toBe('a');
      const sourceEntry = (await readTree(ctx, olderTree)).entries[0]?.id;
      expect((await readIndex(ctx)).entries[0]?.id).toBe(sourceEntry);
    });
  });

  describe.each([
    {
      label: 'a branch name',
      source: () => 'other',
      expected: (older: string) => ({ ref: 'refs/heads/other', treeish: older }),
    },
    {
      label: 'HEAD',
      source: () => 'HEAD',
      expected: (_older: string, newer: string) => ({ ref: 'refs/heads/main', treeish: newer }),
    },
    {
      label: 'a tag name',
      source: () => 'v1',
      expected: (older: string) => ({ ref: 'refs/tags/v1', treeish: older }),
    },
    {
      label: 'an annotated tag of a commit',
      source: () => 'v2',
      expected: (older: string) => ({ ref: 'refs/tags/v2', treeish: older }),
    },
    {
      label: 'an annotated tag of a tree',
      source: () => 'vt',
      expected: (_older: string, _newer: string, _tree: string, treeTag: string) => ({
        ref: 'refs/tags/vt',
        treeish: treeTag,
      }),
    },
    {
      label: 'an object id',
      source: (older: string) => older,
      expected: (older: string) => ({ treeish: older }),
    },
    {
      label: 'a revision expression',
      source: () => 'other~0',
      expected: (older: string) => ({ treeish: older }),
    },
    {
      label: 'a tree id',
      source: (_older: string, _newer: string, tree: string) => tree,
      expected: (_older: string, _newer: string, tree: string) => ({ treeish: tree }),
    },
  ])('When the path is restored from $label', ({ source, expected }) => {
    it('Then the smudge metadata names the ref and the treeish git sends', async () => {
      // Arrange
      const { ctx, older, newer, olderTree, treeTag } = await seedWithOlderBranch();
      const materialize = vi.spyOn(materializeTreeMod, 'materializeTreeJudging');
      const sut = checkout;

      // Act
      await sut(ctx, { paths: ['a.txt'], source: source(older, newer, olderTree) });

      // Assert
      expect(materialize.mock.calls[0]?.[1].checkoutMetadata).toEqual(
        expected(older, newer, olderTree, treeTag),
      );
    });
  });

  describe('When the path restored from the index fails to materialize', () => {
    it('Then the index lock is released', async () => {
      // Arrange
      const { ctx } = await seedWithOlderBranch();
      const failure = new Error('materialize failed');
      vi.spyOn(materializeTreeMod, 'materializeTreeJudging').mockRejectedValueOnce(failure);
      const sut = checkout;

      // Act
      const error = await sut(ctx, { paths: ['a.txt'] }).catch((e: unknown) => e);

      // Assert
      expect(error).toBe(failure);
      expect(await ctx.fs.exists(`${ctx.layout.gitDir}/index.lock`)).toBe(false);
    });
  });

  describe('When the path is restored from the index', () => {
    it('Then no smudge metadata is sent', async () => {
      // Arrange
      const { ctx } = await seedWithOlderBranch();
      const materialize = vi.spyOn(materializeTreeMod, 'materializeTreeJudging');
      const sut = checkout;

      // Act
      await sut(ctx, { paths: ['a.txt'] });

      // Assert
      expect(materialize.mock.calls[0]?.[1].checkoutMetadata).toBeUndefined();
    });
  });
});

describe('Given a path restore whose source names nothing', () => {
  describe.each([
    { label: 'an unknown name', source: 'missing-rev' },
    { label: 'a revision expression past the root', source: 'HEAD~5' },
  ])('When the path is restored from $label', ({ source }) => {
    it('Then it refuses REVPARSE_UNRESOLVED naming the source as given', async () => {
      // Arrange
      const { ctx } = await seedWithOlderBranch();
      const sut = checkout;

      // Act
      let caught: unknown;
      try {
        await sut(ctx, { paths: ['a.txt'], source });
      } catch (err) {
        caught = err;
      }

      // Assert
      expect((caught as TsgitError).data).toEqual({
        code: 'REVPARSE_UNRESOLVED',
        expression: source,
      });
    });
  });

  describe('When the path is restored from a full object id absent from the store', () => {
    it('Then it refuses OBJECT_NOT_FOUND naming that id', async () => {
      // Arrange
      const { ctx } = await seedWithOlderBranch();
      const absent = '1234567890123456789012345678901234567890';
      const sut = checkout;

      // Act
      let caught: unknown;
      try {
        await sut(ctx, { paths: ['a.txt'], source: absent });
      } catch (err) {
        caught = err;
      }

      // Assert
      expect((caught as TsgitError).data).toEqual({ code: 'OBJECT_NOT_FOUND', id: absent });
    });
  });

  describe('When resolving the source fails for another reason', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('Then that failure propagates unchanged', async () => {
      // Arrange
      const { ctx } = await seedWithOlderBranch();
      const failure = new TsgitError({
        code: 'REVPARSE_AMBIGUOUS',
        expression: 'x',
        candidates: [],
      });
      vi.spyOn(revParseMod, 'evaluateRevision').mockRejectedValue(failure);
      const sut = checkout;

      // Act
      const attempt = sut(ctx, { paths: ['a.txt'], source: 'other' });

      // Assert
      await expect(attempt).rejects.toBe(failure);
    });
  });
});

describe('Given a path restore whose pathspec is spelled with `.` components', () => {
  describe('When the pathspec matches nothing', () => {
    it('Then PATHSPEC_NO_MATCH names the pathspec as spelled', async () => {
      // Arrange
      const { ctx } = await seedWithOlderBranch();
      const sut = checkout;

      // Act
      let caught: unknown;
      try {
        await sut(ctx, { paths: ['./nomatch'], source: 'HEAD' });
      } catch (err) {
        caught = err;
      }

      // Assert
      expect((caught as TsgitError).data).toEqual({
        code: 'PATHSPEC_NO_MATCH',
        pattern: './nomatch',
        patterns: ['./nomatch'],
      });
    });
  });

  describe('When the pathspec names a directory with a trailing `/./`', () => {
    it('Then the files beneath it are restored', async () => {
      // Arrange
      const { ctx } = await seedWithOlderBranch();
      await ctx.fs.mkdir(`${ctx.layout.workDir}/d`);
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/d/x`, 'x');
      await add(ctx, ['d/x']);
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/d/x`, 'zz');
      const sut = checkout;

      // Act
      const result = await sut(ctx, { paths: ['d/./'] });

      // Assert
      expect(result.changedPaths).toBe(1);
      expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/d/x`)).toBe('x');
    });
  });
});

describe('Given every tracked file modified', () => {
  describe('When the whole tree is restored with the `.` pathspec', () => {
    it('Then every file is restored from the index', async () => {
      // Arrange
      const { ctx } = await seedWithOlderBranch();
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'zz');
      const sut = checkout;

      // Act
      const result = await sut(ctx, { paths: ['.'] });

      // Assert
      expect(result.changedPaths).toBe(1);
      expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/a.txt`)).toBe('b');
    });
  });
});

describe('Given a tag whose name a branch symref to nothing also carries', () => {
  describe.each([
    { label: 'a dangling symref', content: 'ref: refs/heads/nowhere\n' },
    { label: 'a broken ref', content: 'garbage\n' },
  ])('When checkout names it while the branch is $label', ({ content }) => {
    it('Then it detaches onto the tag, as no branch resolves', async () => {
      // Arrange
      const { ctx, commitId } = await seedWithBranches();
      await tagCreate(ctx, { name: 'td' });
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/heads/td`, content);
      const sut = checkout;

      // Act
      const result = await sut(ctx, { rev: 'td' });

      // Assert
      expect(result).toMatchObject({ branch: undefined, id: commitId, detached: true });
      expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/HEAD`)).toBe(`${commitId}\n`);
    });
  });
});

describe('checkout — the branch a switch reads', () => {
  describe('Given an existing branch', () => {
    describe('When checkout switches to it', () => {
      it("Then the branch's own read also answers the object it names", async () => {
        // Arrange
        const { ctx, commitId } = await seedWithBranches();
        const featurePath = `${ctx.layout.gitDir}/refs/heads/feature`;
        const open = vi.spyOn(ctx.fs, 'openWithNoFollow');
        const sut = checkout;

        // Act
        const result = await sut(ctx, { rev: 'feature' });

        // Assert
        expect(result.id).toBe(commitId);
        expect(open.mock.calls.filter(([path]) => path === featurePath)).toHaveLength(3);
      });
    });
  });
});

const LOSSY_NAME_BYTES = Uint8Array.of(0xff, 0x2e, 0x74, 0x78, 0x74);
const LITERAL_NAME = '\uFFFD.txt' as FilePath;

const stageLossyTwinOf = async (
  ctx: Awaited<ReturnType<typeof seedWithBranches>>['ctx'],
  content = 'l\n',
): Promise<IndexEntry> => {
  const stat = await ctx.fs.lstat(`${ctx.layout.workDir}/${LITERAL_NAME}`);
  const index = await readIndex(ctx);
  const blob = await writeObject(ctx, {
    type: 'blob',
    id: '' as ObjectId,
    content: new TextEncoder().encode(content),
  });
  const lossy: IndexEntry = {
    ...indexEntryFromStat(stat, FILE_MODE.REGULAR, blob, LITERAL_NAME),
    pathBytes: LOSSY_NAME_BYTES,
  };
  await ctx.fs.write(
    `${ctx.layout.gitDir}/index`,
    await serializeIndexFixtureAsync(
      { ...index, entries: [...index.entries.filter((e) => e.pathBytes === undefined), lossy] },
      ctx,
    ),
  );
  return lossy;
};

describe('checkout — path restore over an index holding a lossy twin', () => {
  describe('Given HEAD holds U+FFFD .txt only and the index also holds raw \\xff.txt', () => {
    describe('When checkout restores the well-formed U+FFFD .txt path from HEAD', () => {
      it('Then the literal file is restored and the raw entry keeps its id and bytes', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${LITERAL_NAME}`, 'u\n');
        await add(ctx, [LITERAL_NAME]);
        await commit(ctx, { message: 'seed', author });
        const lossy = await stageLossyTwinOf(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${LITERAL_NAME}`, 'modified\n');
        const sut = checkout;

        // Act
        await sut(ctx, { paths: [LITERAL_NAME], source: 'HEAD' });

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/${LITERAL_NAME}`)).toBe('u\n');
        const index = await readIndex(ctx);
        const kept = index.entries.find((e) => e.pathBytes !== undefined);
        expect(index.entries).toHaveLength(2);
        expect(kept?.id).toBe(lossy.id);
        expect(kept?.pathBytes).toStrictEqual(LOSSY_NAME_BYTES);
      });
    });
  });

  describe('Given HEAD holds U+FFFD .txt and raw \\xff.txt and the index holds a stale raw entry', () => {
    describe('When checkout restores *.txt from HEAD', () => {
      it('Then the raw entry is reset to the HEAD blob and keeps its bytes', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/${LITERAL_NAME}`, 'u\n');
        await add(ctx, [LITERAL_NAME]);
        const committed = await stageLossyTwinOf(ctx);
        await commit(ctx, { message: 'seed', author });
        await stageLossyTwinOf(ctx, 'stale\n');
        const sut = checkout;

        // Act
        await sut(ctx, { paths: ['*.txt'], source: 'HEAD' });

        // Assert
        const index = await readIndex(ctx);
        const kept = index.entries.find((e) => e.pathBytes !== undefined);
        expect(index.entries).toHaveLength(2);
        expect(kept?.id).toBe(committed.id);
        expect(kept?.pathBytes).toStrictEqual(LOSSY_NAME_BYTES);
      });
    });
  });
});

describe('checkout — file replaced by a directory', () => {
  describe('Given main holds file f and side holds directory f/', () => {
    describe('When checkout side', () => {
      it('Then f/x is materialised in place of the file', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b`, 'b\n');
        await add(ctx, ['b']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'side' });
        await checkout(ctx, { rev: 'side' });
        await ctx.fs.mkdir(`${ctx.layout.workDir}/f`);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f/x`, 'x\n');
        await add(ctx, ['f/x']);
        await commit(ctx, { message: 'adds directory f', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.rmRecursive(`${ctx.layout.workDir}/f`);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f`, 'file\n');
        await add(ctx, ['f']);
        await commit(ctx, { message: 'adds file f', author });

        // Act
        const result = await checkout(ctx, { rev: 'side' });

        // Assert
        expect(result.branch).toBe('refs/heads/side');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f/x`)).toBe('x\n');
        expect((await readIndex(ctx)).entries.map((e) => e.path)).toEqual(['b', 'f/x']);
      });
    });
  });
});

describe('checkout — directory replaced by a file', () => {
  describe('Given side holds directory f/ and main holds file f', () => {
    describe('When checkout main from side', () => {
      it('Then f is materialised as the file in place of the directory', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b`, 'b\n');
        await add(ctx, ['b']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'side' });
        await checkout(ctx, { rev: 'side' });
        await ctx.fs.mkdir(`${ctx.layout.workDir}/f`);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f/x`, 'x\n');
        await add(ctx, ['f/x']);
        await commit(ctx, { message: 'adds directory f', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.rmRecursive(`${ctx.layout.workDir}/f`);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f`, 'file\n');
        await add(ctx, ['f']);
        await commit(ctx, { message: 'adds file f', author });
        await checkout(ctx, { rev: 'side' });

        // Act
        const result = await checkout(ctx, { rev: 'main' });

        // Assert
        expect(result.branch).toBe('refs/heads/main');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f`)).toBe('file\n');
        expect((await readIndex(ctx)).entries.map((e) => e.path)).toEqual(['b', 'f']);
      });
    });
  });

  describe('Given side holds directory f/ with an untracked file inside', () => {
    describe('When checkout main from side', () => {
      it('Then it refuses listing f as untracked and keeps the file', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b`, 'b\n');
        await add(ctx, ['b']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'side' });
        await checkout(ctx, { rev: 'side' });
        await ctx.fs.mkdir(`${ctx.layout.workDir}/f`);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f/x`, 'x\n');
        await add(ctx, ['f/x']);
        await commit(ctx, { message: 'adds directory f', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.rmRecursive(`${ctx.layout.workDir}/f`);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f`, 'file\n');
        await add(ctx, ['f']);
        await commit(ctx, { message: 'adds file f', author });
        await checkout(ctx, { rev: 'side' });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f/y`, 'y\n');

        // Act
        let caught: unknown;
        try {
          await checkout(ctx, { rev: 'main' });
          expect.unreachable();
        } catch (err) {
          caught = err;
        }

        // Assert
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('CHECKOUT_OVERWRITE_DIRTY');
        if (data.code === 'CHECKOUT_OVERWRITE_DIRTY') expect(data.untracked).toEqual(['f']);
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f/y`)).toBe('y\n');
      });
    });
  });

  describe('Given side holds directory f/ with an untracked file in a nested directory', () => {
    describe('When checkout main from side', () => {
      it('Then it refuses listing f as untracked and keeps the nested file', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/b`, 'b\n');
        await add(ctx, ['b']);
        await commit(ctx, { message: 'base', author });
        await branchCreate(ctx, { name: 'side' });
        await checkout(ctx, { rev: 'side' });
        await ctx.fs.mkdir(`${ctx.layout.workDir}/f`);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f/x`, 'x\n');
        await add(ctx, ['f/x']);
        await commit(ctx, { message: 'adds directory f', author });
        await checkout(ctx, { rev: 'main' });
        await ctx.fs.rmRecursive(`${ctx.layout.workDir}/f`);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f`, 'file\n');
        await add(ctx, ['f']);
        await commit(ctx, { message: 'adds file f', author });
        await checkout(ctx, { rev: 'side' });
        await ctx.fs.mkdir(`${ctx.layout.workDir}/f/g`);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f/g/y`, 'y\n');

        // Act
        let caught: unknown;
        try {
          await checkout(ctx, { rev: 'main' });
          expect.unreachable();
        } catch (err) {
          caught = err;
        }

        // Assert
        const data = (caught as TsgitError).data;
        expect(data.code).toBe('CHECKOUT_OVERWRITE_DIRTY');
        if (data.code === 'CHECKOUT_OVERWRITE_DIRTY') expect(data.untracked).toEqual(['f']);
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f/g/y`)).toBe('y\n');
      });
    });
  });
});

describe('checkout — staged changes on a branch switch', () => {
  const seedTwoFiles = async () => {
    const ctx = createMemoryContext();
    await init(ctx);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/f`, 'x');
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/g`, 'y');
    await add(ctx, ['f', 'g']);
    await commit(ctx, { message: 'first', author });
    await branchCreate(ctx, { name: 'feature' });
    return ctx;
  };

  describe('Given an index file that was never written', () => {
    describe('When checkout switches to the branch HEAD is on', () => {
      it('Then every tracked file is materialised (initial checkout)', async () => {
        // Arrange
        const ctx = await seedTwoFiles();
        await ctx.fs.rm(`${ctx.layout.gitDir}/index`);
        await ctx.fs.rm(`${ctx.layout.workDir}/f`);
        await ctx.fs.rm(`${ctx.layout.workDir}/g`);

        // Act
        await checkout(ctx, { rev: 'main' });

        // Assert
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/f`)).toBe('x');
        expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/g`)).toBe('y');
      });
    });
  });

  describe('Given every file removed from an index that still exists', () => {
    describe('When checkout switches to a branch with the same tree', () => {
      it('Then the staged deletions are kept', async () => {
        // Arrange
        const ctx = await seedTwoFiles();
        const { rm } = await import('../../../../src/application/commands/rm.js');
        await rm(ctx, ['f', 'g']);

        // Act
        await checkout(ctx, { rev: 'feature' });

        // Assert
        expect((await readIndex(ctx)).entries).toHaveLength(0);
        expect(await ctx.fs.exists(`${ctx.layout.workDir}/f`)).toBe(false);
      });
    });
  });
});

describe('checkout of a glob whose only match an exclusion removes', () => {
  describe('Given only skip.ts tracked', () => {
    describe('When checkout names *.ts and excludes skip.ts', () => {
      it('Then the glob counts as matched and nothing is refused or restored', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/skip.ts`, 'v1');
        await add(ctx, ['skip.ts']);
        await commit(ctx, { message: 'v1', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/skip.ts`, 'v2');
        const sut = checkout;

        // Act
        const result = await sut(ctx, { paths: ['*.ts', '!skip.ts'] });

        // Assert
        expect(result.changedPaths).toBe(0);
        expect(new TextDecoder().decode(await ctx.fs.read(`${ctx.layout.workDir}/skip.ts`))).toBe(
          'v2',
        );
      });
    });
  });
});

describe('checkout of a glob whose only match an exclusion removes, with a post-checkout hook', () => {
  describe('Given only skip.ts tracked and modified', () => {
    describe('When checkout names *.ts and excludes skip.ts', () => {
      it('Then the result reports the unmoved HEAD and post-checkout fires with the file flag', async () => {
        // Arrange
        const runner = new MemoryHookRunner();
        const ctx = createMemoryContext({ hooks: runner });
        await init(ctx);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/skip.ts`, 'v1');
        await add(ctx, ['skip.ts']);
        const tip = await commit(ctx, { message: 'v1', author });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/skip.ts`, 'v2');
        const before = runner.calls.length;
        const sut = checkout;

        // Act
        const result = await sut(ctx, { paths: ['*.ts', '!skip.ts'] });

        // Assert
        expect(result).toEqual({
          branch: undefined,
          id: tip.id,
          detached: false,
          changedPaths: 0,
        });
        const post = runner.calls.slice(before).filter((call) => call.name === 'post-checkout');
        expect(post.map((call) => call.args)).toEqual([[tip.id, tip.id, '0']]);
      });
    });
  });
});

describe('checkout — a switch from an unborn HEAD', () => {
  const file = (ctx: ReturnType<typeof createMemoryContext>, path: string): string =>
    `${ctx.layout.workDir}/${path}`;

  const writeAndAdd = async (
    ctx: ReturnType<typeof createMemoryContext>,
    path: string,
    content: string,
  ): Promise<void> => {
    await ctx.fs.writeUtf8(file(ctx, path), content);
    await add(ctx, [path]);
  };

  /** git's `checkout --orphan <name>`: HEAD moves, index and work tree stay. */
  const orphan = (ctx: ReturnType<typeof createMemoryContext>, name: string) =>
    ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, `${REF_PREFIX}${name}\n`);

  const seedMain = async (files: Readonly<Record<string, string>>) => {
    const ctx = createMemoryContext();
    await init(ctx);
    for (const [path, content] of Object.entries(files)) await writeAndAdd(ctx, path, content);
    const main = await commit(ctx, { message: 'first', author });
    return { ctx, main: main.id };
  };

  /** The index file never written, as in a repository whose first checkout is this one. */
  const seedFetched = async (files: Readonly<Record<string, string>>) => {
    const { ctx, main } = await seedMain(files);
    await ctx.fs.rm(`${ctx.layout.gitDir}/index`);
    for (const path of Object.keys(files)) await ctx.fs.rm(file(ctx, path));
    await ctx.fs.rmRecursive(file(ctx, 'dir'));
    await orphan(ctx, 'fresh');
    return { ctx, main };
  };

  describe('Given an orphan HEAD and a commit-backed main', () => {
    describe('When checkout detaches at main', () => {
      it('Then HEAD detaches and the reflog moves from the orphan', async () => {
        // Arrange
        const { ctx, main } = await seedMain({ f: 'a' });
        await orphan(ctx, 'o');
        const sut = checkout;

        // Act
        const result = await sut(ctx, { rev: 'main', detach: true });

        // Assert
        expect(result).toEqual({ branch: undefined, id: main, detached: true, changedPaths: 0 });
        const last = (await readReflog(ctx, 'HEAD' as RefName)).at(-1);
        expect(last?.message).toBe('checkout: moving from o to main');
      });
    });
  });

  describe("Given orphan o whose staged f is main's f", () => {
    describe('When checkout switches to side, where f differs', () => {
      it('Then it refuses f as a local change and nothing moves', async () => {
        // Arrange
        const { ctx } = await seedMain({ f: 'a' });
        await branchCreate(ctx, { name: 'side' });
        await checkout(ctx, { rev: 'side' });
        await writeAndAdd(ctx, 'f', 'b');
        await commit(ctx, { message: 'second', author });
        await checkout(ctx, { rev: 'main' });
        await orphan(ctx, 'o');
        const sut = checkout;

        // Act
        const result = await refusalOf(() => sut(ctx, { rev: 'side' }));

        // Assert
        expect(result).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: ['f'],
          untracked: [],
        });
        expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/HEAD`)).toBe(`${REF_PREFIX}o\n`);
        expect(await ctx.fs.readUtf8(file(ctx, 'f'))).toBe('a');
      });
    });
  });

  describe('Given an index file that was never written', () => {
    describe('When checkout switches to main', () => {
      it('Then it checks the whole tree out as an initial checkout', async () => {
        // Arrange
        const { ctx } = await seedFetched({ 'dir/x': 'x', f: 'a' });
        const sut = checkout;

        // Act
        const result = await sut(ctx, { rev: 'main' });

        // Assert
        expect(result.changedPaths).toBe(2);
        expect(await ctx.fs.readUtf8(file(ctx, 'dir/x'))).toBe('x');
        expect(await ctx.fs.readUtf8(file(ctx, 'f'))).toBe('a');
      });
    });
  });

  describe.each([
    ['a plain switch', {}],
    ['a detached switch', { detach: true }],
  ] as const)(
    "Given an untracked f identical to main's and no index file (%s)",
    (_label, extra) => {
      describe('When checkout switches to main', () => {
        it('Then it refuses f as untracked', async () => {
          // Arrange
          const { ctx } = await seedFetched({ f: 'a' });
          await ctx.fs.writeUtf8(file(ctx, 'f'), 'a');
          const sut = checkout;

          // Act
          const result = await refusalOf(() => sut(ctx, { rev: 'main', ...extra }));

          // Assert
          expect(result).toEqual({
            code: 'CHECKOUT_OVERWRITE_DIRTY',
            localChanges: [],
            untracked: ['f'],
          });
        });
      });
    },
  );

  describe("Given an untracked f differing from main's and no index file", () => {
    describe('When checkout forces the switch to main', () => {
      it("Then f takes main's content", async () => {
        // Arrange
        const { ctx } = await seedFetched({ f: 'a' });
        await ctx.fs.writeUtf8(file(ctx, 'f'), 'other');
        const sut = checkout;

        // Act
        await sut(ctx, { rev: 'main', force: true });

        // Assert
        expect(await ctx.fs.readUtf8(file(ctx, 'f'))).toBe('a');
      });
    });
  });

  describe("Given an empty index file and an untracked f identical to main's", () => {
    describe('When checkout switches to main', () => {
      it('Then it refuses f as untracked', async () => {
        // Arrange
        const { ctx } = await seedFetched({ f: 'a' });
        await ctx.fs.writeUtf8(file(ctx, 'f'), 'a');
        await add(ctx, ['f']);
        await rm(ctx, ['f'], { cached: true });
        const sut = checkout;

        // Act
        const result = await refusalOf(() => sut(ctx, { rev: 'main' }));

        // Assert
        expect(result).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: [],
          untracked: ['f'],
        });
      });
    });
  });

  const seedStagedDir = async (ignoreCase: boolean) => {
    const { ctx } = await seedMain({ f: 'a' });
    await branchCreate(ctx, { name: 'tgt' });
    await checkout(ctx, { rev: 'tgt' });
    await writeAndAdd(ctx, 'dir/x', 'x');
    await commit(ctx, { message: 'tgt', author });
    await checkout(ctx, { rev: 'main' });
    await rm(ctx, ['f']);
    await ctx.fs.writeUtf8(file(ctx, 'dir'), 's');
    await add(ctx, ['dir']);
    await orphan(ctx, 'o');
    await updateConfigEntries(ctx, [
      { section: 'core', key: 'ignorecase', value: String(ignoreCase) },
    ]);
    return ctx;
  };

  describe('Given core.ignoreCase true and a staged dir the target has as a directory', () => {
    describe('When checkout switches to tgt', () => {
      it('Then the stat-clean staged dir is replaced by the target directory', async () => {
        // Arrange
        const ctx = await seedStagedDir(true);
        const sut = checkout;

        // Act
        const result = await refusalOf(() => sut(ctx, { rev: 'tgt' }));

        // Assert
        expect(result).toBeUndefined();
        expect((await readIndex(ctx)).entries.map((entry) => entry.path)).toEqual(['dir/x', 'f']);
        expect(await ctx.fs.readUtf8(file(ctx, 'dir/x'))).toBe('x');
      });
    });
  });

  describe('Given core.ignoreCase false and a staged dir the target has as a directory', () => {
    describe('When checkout switches to tgt', () => {
      it('Then it refuses dir as untracked', async () => {
        // Arrange
        const ctx = await seedStagedDir(false);
        const sut = checkout;

        // Act
        const result = await refusalOf(() => sut(ctx, { rev: 'tgt' }));

        // Assert
        expect(result).toEqual({
          code: 'CHECKOUT_OVERWRITE_DIRTY',
          localChanges: [],
          untracked: ['dir'],
        });
      });
    });
  });
});

describe('Given a switch from an unborn HEAD over an index that was written', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('When checkout switches to a branch', () => {
    it('Then the index counts as refreshed against the empty tree', async () => {
      // Arrange
      const { ctx } = await seedWithOlderBranch();
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, 'ref: refs/heads/orphan\n');
      const materialize = vi.spyOn(materializeTreeMod, 'materializeTreeJudging');
      const sut = checkout;

      // Act
      const outcome = await sut(ctx, { rev: 'other' }).catch((error: unknown) => error);

      // Assert
      expect(materialize.mock.calls[0]?.[1]).toMatchObject({
        headTree: '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
        refreshedIndex: true,
      });
      expect(outcome).toMatchObject({ data: { code: 'CHECKOUT_OVERWRITE_DIRTY' } });
    });
  });
});

describe('Given a switch from a born HEAD', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('When checkout switches to a branch', () => {
    it('Then the index counts as refreshed against the HEAD tree', async () => {
      // Arrange
      const { ctx, newer } = await seedWithOlderBranch();
      const headTree = (await readTree(ctx, newer)).id;
      const materialize = vi.spyOn(materializeTreeMod, 'materializeTreeJudging');
      const sut = checkout;

      // Act
      await sut(ctx, { rev: 'other' });

      // Assert
      expect(materialize.mock.calls[0]?.[1]).toMatchObject({ headTree, refreshedIndex: true });
    });
  });
});

describe('Given checkout.guess = bogus in the repository config', () => {
  const seedBadGuess = async () => {
    const seeded = await seedWithBranches();
    await updateConfigEntries(seeded.ctx, [{ section: 'checkout', key: 'guess', value: 'bogus' }]);
    await seeded.ctx.fs.writeUtf8(`${seeded.ctx.layout.workDir}/a.txt`, 'edited');
    return seeded;
  };

  describe.each([
    { mode: 'a branch switch', opts: { rev: 'main' } },
    { mode: 'a path restore', opts: { paths: ['a.txt'] } },
  ])('When checkout runs $mode', ({ opts }) => {
    it('Then it refuses checkout.guess and leaves HEAD and the work tree untouched', async () => {
      // Arrange
      const { ctx } = await seedBadGuess();
      const headBefore = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/HEAD`);
      const sut = checkout;

      // Act
      const result = await refusalOf(() => sut(ctx, opts));

      // Assert
      expect(result).toMatchObject({
        code: 'CONFIG_BAD_BOOLEAN_VALUE',
        key: 'checkout.guess',
        value: 'bogus',
      });
      expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/HEAD`)).toBe(headBefore);
      expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/a.txt`)).toBe('edited');
    });
  });
});

const appendRawConfig = async (ctx: Context, fragment: string): Promise<void> => {
  const path = `${ctx.layout.gitDir}/config`;
  await ctx.fs.writeUtf8(path, (await ctx.fs.readUtf8(path)) + fragment);
  __resetConfigCacheForTests();
};

const IGNORE_SUBMODULES_BOGUS = '[diff]\n\tignoreSubmodules = bogus\n';
const IGNORE_SUBMODULES_REFUSAL = {
  code: 'CONFIG_INVALID_ENUM_VALUE',
  key: 'diff.ignoresubmodules',
  value: 'bogus',
};
const GUESS_MAYBE = '[checkout]\n\tguess = maybe\n';

describe('Given a malformed diff.ignoreSubmodules in the repository config', () => {
  describe.each([
    { mode: 'a branch switch', opts: { rev: 'feature' } },
    { mode: 'a branch creation', opts: { createBranch: { name: 'nb' } } },
    { mode: 'a path restore', opts: { paths: ['a.txt'] } },
  ])('When checkout runs $mode', ({ opts }) => {
    it('Then it refuses the bogus mode and leaves HEAD and the work tree untouched', async () => {
      // Arrange
      const { ctx } = await seedWithBranches();
      await appendRawConfig(ctx, IGNORE_SUBMODULES_BOGUS);
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/a.txt`, 'edited');
      const headBefore = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/HEAD`);
      const sut = checkout;

      // Act
      const result = await refusalOf(() => sut(ctx, opts));

      // Assert
      expect(result).toMatchObject(IGNORE_SUBMODULES_REFUSAL);
      expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/HEAD`)).toBe(headBefore);
      expect(await ctx.fs.readUtf8(`${ctx.layout.workDir}/a.txt`)).toBe('edited');
    });
  });

  describe('When checkout runs over a valueless entry', () => {
    it('Then it refuses the missing value', async () => {
      // Arrange
      const { ctx } = await seedWithBranches();
      await appendRawConfig(ctx, '[diff]\n\tignoreSubmodules\n');
      const sut = checkout;

      // Act
      const result = await refusalOf(() => sut(ctx, { rev: 'feature' }));

      // Assert
      expect(result).toMatchObject({ code: 'CONFIG_MISSING_VALUE', key: 'diff.ignoresubmodules' });
    });
  });

  describe.each([
    {
      order: 'above a bad checkout.guess',
      fragment: IGNORE_SUBMODULES_BOGUS + GUESS_MAYBE,
      expected: IGNORE_SUBMODULES_REFUSAL,
    },
    {
      order: 'below a bad checkout.guess',
      fragment: GUESS_MAYBE + IGNORE_SUBMODULES_BOGUS,
      expected: { code: 'CONFIG_BAD_BOOLEAN_VALUE', key: 'checkout.guess' },
    },
    {
      order: 'above a bad core.ignorecase',
      fragment: `${IGNORE_SUBMODULES_BOGUS}[core]\n\tignorecase = maybe\n`,
      expected: IGNORE_SUBMODULES_REFUSAL,
    },
    {
      order: 'below a bad core.ignorecase',
      fragment: `[core]\n\tignorecase = maybe\n${IGNORE_SUBMODULES_BOGUS}`,
      expected: { code: 'CONFIG_BAD_BOOLEAN_VALUE', key: 'core.ignorecase' },
    },
  ])('When checkout runs with the entry $order', ({ fragment, expected }) => {
    it('Then the lower line is refused', async () => {
      // Arrange
      const { ctx } = await seedWithBranches();
      await appendRawConfig(ctx, fragment);
      const sut = checkout;

      // Act
      const result = await refusalOf(() => sut(ctx, { rev: 'feature' }));

      // Assert
      expect(result).toMatchObject(expected);
    });
  });
});
