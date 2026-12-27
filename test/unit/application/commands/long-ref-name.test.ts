import { beforeEach, describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { bundleCreate } from '../../../../src/application/commands/bundle-create.js';
import { describe as describeRevision } from '../../../../src/application/commands/describe.js';
import { fsck } from '../../../../src/application/commands/fsck.js';
import { init } from '../../../../src/application/commands/init.js';
import { collectRetentionRoots } from '../../../../src/application/commands/internal/fsck/roots.js';
import { nameRev } from '../../../../src/application/commands/name-rev.js';
import { reflog } from '../../../../src/application/commands/reflog.js';
import { remoteShow } from '../../../../src/application/commands/remote.js';
import { revList } from '../../../../src/application/commands/rev-list.js';
import { revParse } from '../../../../src/application/commands/rev-parse.js';
import { loadRefDecorations } from '../../../../src/application/primitives/internal/ref-decorations.js';
import { appendReflog, readReflog } from '../../../../src/application/primitives/reflog-store.js';
import {
  readRefCandidate,
  resolveListedRef,
  resolveRefForReading,
} from '../../../../src/application/primitives/resolve-ref.js';
import { MAX_SYMBOLIC_REF_DEPTH } from '../../../../src/application/primitives/types.js';
import { commitGraphRoots } from '../../../../src/application/primitives/write-commit-graph.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import { writeTree } from '../../../../src/application/primitives/write-tree.js';
import { permissionDenied } from '../../../../src/domain/error.js';
import { encodeEscaped } from '../../../../src/domain/objects/encoding.js';
import type { Commit, ObjectId, RefName } from '../../../../src/domain/objects/index.js';
import type { Context } from '../../../../src/ports/context.js';
import { withNameLimit } from '../primitives/fixtures.js';

const LONG = 'x'.repeat(300);
const LONG_NAMES = [
  { label: 'a raw byte below a long component', name: `refs/heads/${LONG}/\uDCFF` as RefName },
  { label: 'a long last component', name: `refs/heads/${LONG}` as RefName },
];

const EPOCH_SECONDS = 1_700_000_000;
const ZERO_ID = '0'.repeat(40) as ObjectId;

const writeCommit = async (
  ctx: Context,
  message: string,
  parents: ReadonlyArray<ObjectId>,
): Promise<ObjectId> => {
  const tree = await writeTree(ctx, []);
  const identity = { name: 'A', email: 'a@x', timestamp: EPOCH_SECONDS, timezoneOffset: '+0000' };
  const data: Commit['data'] = {
    tree,
    parents,
    author: identity,
    committer: identity,
    message,
    extraHeaders: [],
  };
  return writeObject(ctx, { type: 'commit', id: '' as ObjectId, data });
};

interface Seeded {
  readonly ctx: Context;
  readonly main: ObjectId;
  /** Reachable from the long name alone. */
  readonly side: ObjectId;
}

/** A clone holding `name` in its packed refs, on a file system with a longest component. */
const seedLongName = async (name: RefName): Promise<Seeded> => {
  const ctx = createMemoryContext();
  await init(ctx);
  const main = await writeCommit(ctx, 'base', []);
  const side = await writeCommit(ctx, 'aside', [main]);
  const { gitDir } = ctx.layout;
  await ctx.fs.writeUtf8(`${gitDir}/refs/heads/main`, `${main}\n`);
  await ctx.fs.write(`${gitDir}/packed-refs`, encodeEscaped(`${side} ${name}\n`));
  await ctx.fs.writeUtf8(
    `${gitDir}/config`,
    '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = u\n\tfetch = +refs/heads/*:refs/heads/*\n',
  );
  return { ctx: withNameLimit(ctx), main, side };
};

describe.each(LONG_NAMES)('Given a packed ref of $label', ({ name }) => {
  let seeded: Seeded;

  beforeEach(async () => {
    seeded = await seedLongName(name);
  });

  describe('When the repository is checked', () => {
    it('Then the ref roots its commit and no fault is found', async () => {
      // Arrange
      const sut = fsck;

      // Act
      const result = await sut(seeded.ctx);

      // Assert
      expect(result).toEqual({ findings: [{ type: 'root', id: seeded.main }], exitCode: 0 });
    });
  });

  describe('When the retention roots are collected', () => {
    it('Then they hold its commit', async () => {
      // Arrange
      const sut = collectRetentionRoots;

      // Act
      const result = await sut(seeded.ctx);

      // Assert
      expect(result).toEqual(new Set([seeded.main, seeded.side]));
    });
  });

  describe('When every ref is listed as commits', () => {
    it('Then its commit is among them', async () => {
      // Arrange
      const sut = revList;

      // Act
      const result = await sut(seeded.ctx, { all: true });

      // Assert
      expect(result.count).toBe(2);
    });
  });

  describe('When its commit is described by every ref', () => {
    it('Then its name answers', async () => {
      // Arrange
      const sut = describeRevision;

      // Act
      const result = await sut(seeded.ctx, seeded.side, { all: true });

      // Assert
      expect(result.name).toBe(name.slice('refs/'.length));
    });
  });

  describe('When its commit is named', () => {
    it('Then its name answers', async () => {
      // Arrange
      const sut = nameRev;

      // Act
      const result = await sut(seeded.ctx, seeded.side);

      // Assert
      expect(result?.ref).toBe(name);
    });
  });

  describe('When a blob it points at is named', () => {
    it('Then its name answers', async () => {
      // Arrange
      const { ctx } = seeded;
      const blob = await writeObject(ctx, {
        type: 'blob',
        id: '' as ObjectId,
        content: new Uint8Array([1]),
      });
      await ctx.fs.write(`${ctx.layout.gitDir}/packed-refs`, encodeEscaped(`${blob} ${name}\n`));
      const sut = nameRev;

      // Act
      const result = await sut(ctx, blob);

      // Assert
      expect(result?.ref).toBe(name);
    });
  });

  describe('When a commit message is searched from every ref', () => {
    it('Then its commit is found', async () => {
      // Arrange
      const sut = revParse;

      // Act
      const result = await sut(seeded.ctx, ':/aside');

      // Assert
      expect(result).toMatchObject([{ id: seeded.side }]);
    });
  });

  describe('When the ref decorations are loaded', () => {
    it('Then its commit carries its name', async () => {
      // Arrange
      const sut = loadRefDecorations;

      // Act
      const result = await sut(seeded.ctx);

      // Assert
      expect(result.get(seeded.side)).toEqual([{ kind: 'branch', name }]);
    });
  });

  describe('When the roots of the commit graph are read', () => {
    it('Then its commit is one', async () => {
      // Arrange
      const sut = commitGraphRoots;

      // Act
      const result = await sut(seeded.ctx);

      // Assert
      expect(result).toContain(seeded.side);
    });
  });

  describe('When its remote is shown', () => {
    it('Then its value is among the tracking refs', async () => {
      // Arrange
      const sut = remoteShow;

      // Act
      const result = await sut(seeded.ctx, { name: 'origin' });

      // Assert
      expect(result.remote.trackingRefs.get(name)).toBe(seeded.side);
    });
  });

  describe('When the unreachable entries of the HEAD log expire', () => {
    it('Then the entry of its commit stays', async () => {
      // Arrange
      const head = 'HEAD' as RefName;
      const { ctx, side } = seeded;
      const identity = {
        name: 'A',
        email: 'a@x',
        timestamp: EPOCH_SECONDS,
        timezoneOffset: '+0000',
      };
      await appendReflog(ctx, head, { oldId: ZERO_ID, newId: side, identity, message: 'm' });
      const sut = reflog;

      // Act
      await sut(ctx, { action: 'expire', ref: 'HEAD', expire: 'never', expireUnreachable: 'now' });

      // Assert
      expect(await readReflog(ctx, head)).toHaveLength(1);
    });
  });

  describe('When a bundle of every ref is created', () => {
    it('Then it packs its commit and does not name the ref, as git does', async () => {
      // Arrange
      const sut = bundleCreate;

      // Act
      const result = await sut(seeded.ctx, { all: true });

      // Assert
      expect(result.refs.map((ref) => ref.name)).toEqual(['refs/heads/main', 'HEAD']);
      expect(result.objectCount).toBe(3);
    });
  });

  describe('When its name is read as a revision candidate', () => {
    it('Then it is broken, as git reads its path', async () => {
      // Arrange
      const sut = readRefCandidate;

      // Act
      const result = await sut(seeded.ctx, name);

      // Assert
      expect(result).toEqual({ kind: 'broken' });
    });
  });
});

describe('Given a ref whose loose file the permissions refuse', () => {
  describe('When a bundle of every ref is created', () => {
    it('Then the refusal stays', async () => {
      // Arrange
      const { ctx } = await seedLongName('refs/heads/side' as RefName);
      const refused = `${ctx.layout.gitDir}/refs/heads/main`;
      const denied: Context = {
        ...ctx,
        fs: new Proxy(ctx.fs, {
          get: (target, key) => {
            const member: unknown = Reflect.get(target, key);
            if (typeof member !== 'function') return member;
            return (...args: ReadonlyArray<unknown>) =>
              args[0] === refused
                ? Promise.reject(permissionDenied(refused))
                : member.apply(target, args);
          },
        }),
      };
      const sut = bundleCreate;

      // Act
      const result = await sut(denied, { all: true }).catch(
        (err: { readonly data: unknown }) => err.data,
      );

      // Assert
      expect(result).toEqual({ code: 'PERMISSION_DENIED', path: refused });
    });
  });
});

const ORIGIN_HEAD = 'refs/remotes/origin/HEAD' as RefName;
const DENIED = 'refs/remotes/denied' as RefName;

/** Every way the target of a symbolic ref names nothing git can read. */
const UNREADABLE_TARGETS = [
  { label: 'a packed name too long for a path', target: `refs/heads/${LONG}` },
  { label: 'a missing name too long for a path', target: `refs/heads/${LONG}y` },
  { label: 'a missing name', target: 'refs/heads/gone' },
  { label: 'a name under a loose ref', target: 'refs/heads/main/x' },
  { label: 'itself', target: ORIGIN_HEAD },
  { label: 'a name git refuses', target: 'refs/heads/a..b' },
  { label: 'a file the permissions refuse', target: DENIED },
];

/** `base` where every call on `path` fails with `failure`. */
const failingAt = (base: Context, path: string, failure: Error): Context => ({
  ...base,
  fs: new Proxy(base.fs, {
    get: (target, key) => {
      const member: unknown = Reflect.get(target, key);
      if (typeof member !== 'function') return member;
      return (...args: ReadonlyArray<unknown>) =>
        args[0] === path ? Promise.reject(failure) : member.apply(target, args);
    },
  }),
});

const LONG_NAME = `refs/heads/${LONG}` as RefName;

/** A packed long branch beside a remote HEAD that points at `target`. */
const seedRemoteHead = async (target: string): Promise<Seeded> => {
  const { ctx, ...ids } = await seedLongName(LONG_NAME);
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/${ORIGIN_HEAD}`, `ref: ${target}\n`);
  const denied = `${ctx.layout.gitDir}/${DENIED}`;
  return { ctx: failingAt(ctx, denied, permissionDenied(denied)), ...ids };
};

describe.each(UNREADABLE_TARGETS)('Given a remote HEAD that points at $label', ({ target }) => {
  let seeded: Seeded;

  beforeEach(async () => {
    seeded = await seedRemoteHead(target);
  });

  describe('When the repository is checked', () => {
    it('Then the ref alone is reported as pointing at no object', async () => {
      // Arrange
      const sut = fsck;

      // Act
      const result = await sut(seeded.ctx);

      // Assert
      const pointers = result.findings.filter(
        (finding) => finding.type === 'bad-ref' && finding.msgId === 'badRefOid',
      );
      expect(pointers).toMatchObject([{ ref: ORIGIN_HEAD, target: ZERO_ID }]);
      expect(result.findings).toContainEqual({ type: 'root', id: seeded.main });
    });
  });

  describe('When a bundle of every ref is created', () => {
    it('Then it leaves the ref out', async () => {
      // Arrange
      const sut = bundleCreate;

      // Act
      const result = await sut(seeded.ctx, { all: true });

      // Assert
      expect(result.refs.map((ref) => ref.name)).toEqual(['refs/heads/main', 'HEAD']);
      expect(result.objectCount).toBe(3);
    });
  });

  describe('When every ref is listed as commits', () => {
    it('Then the others are walked', async () => {
      // Arrange
      const sut = revList;

      // Act
      const result = await sut(seeded.ctx, { all: true });

      // Assert
      expect(new Set(result.entries.map((entry) => entry.id))).toEqual(
        new Set([seeded.main, seeded.side]),
      );
    });
  });

  describe('When a commit is described by every ref', () => {
    it('Then the name of another ref answers', async () => {
      // Arrange
      const sut = describeRevision;

      // Act
      const result = await sut(seeded.ctx, seeded.side, { all: true });

      // Assert
      expect(result.name).toBe(LONG_NAME.slice('refs/'.length));
    });
  });

  describe('When a commit is named', () => {
    it('Then the name of another ref answers', async () => {
      // Arrange
      const sut = nameRev;

      // Act
      const result = await sut(seeded.ctx, seeded.side);

      // Assert
      expect(result?.ref).toBe(LONG_NAME);
    });
  });

  describe('When a commit message is searched from every ref', () => {
    it('Then the commit of another ref is found', async () => {
      // Arrange
      const sut = revParse;

      // Act
      const result = await sut(seeded.ctx, ':/aside');

      // Assert
      expect(result).toMatchObject([{ id: seeded.side }]);
    });
  });

  describe('When the ref decorations are loaded', () => {
    it('Then no commit carries its name', async () => {
      // Arrange
      const sut = loadRefDecorations;

      // Act
      const result = await sut(seeded.ctx);

      // Assert
      expect([...result.values()].flat().map((decoration) => decoration.name)).not.toContain(
        ORIGIN_HEAD,
      );
      expect(result.get(seeded.side)).toEqual([{ kind: 'branch', name: LONG_NAME }]);
    });
  });

  describe('When the roots of the commit graph are read', () => {
    it('Then they are the commits of the others', async () => {
      // Arrange
      const sut = commitGraphRoots;

      // Act
      const result = await sut(seeded.ctx);

      // Assert
      expect(new Set(result)).toEqual(new Set([seeded.main, seeded.side]));
    });
  });

  describe('When its remote is shown', () => {
    it('Then it has no value', async () => {
      // Arrange
      const { ctx } = seeded;
      await ctx.fs.writeUtf8(
        `${ctx.layout.gitDir}/config`,
        '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = u\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n',
      );
      const sut = remoteShow;

      // Act
      const result = await sut(ctx, { name: 'origin' });

      // Assert
      expect(result.remote.trackingRefs).toEqual(new Map());
    });
  });

  describe('When it is resolved as a listed ref', () => {
    it('Then it names no object', async () => {
      // Arrange
      const sut = resolveListedRef;

      // Act
      const result = await sut(seeded.ctx, ORIGIN_HEAD);

      // Assert
      expect(result).toBeUndefined();
    });
  });
});

describe.each(UNREADABLE_TARGETS.filter(({ target }) => target !== DENIED))(
  'Given a remote HEAD that gc knows to have no value: it points at $label',
  ({ target }) => {
    describe('When the retention roots are collected', () => {
      it('Then they are the commits of the others', async () => {
        // Arrange
        const { ctx, main, side } = await seedRemoteHead(target);
        const sut = collectRetentionRoots;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result).toEqual(new Set([main, side]));
      });
    });
  },
);

describe('Given a remote HEAD that points at a file the permissions refuse', () => {
  describe('When the retention roots are collected', () => {
    it('Then the refusal stays', async () => {
      // Arrange
      const { ctx } = await seedRemoteHead(DENIED);
      const sut = collectRetentionRoots;

      // Act
      const result = await sut(ctx).catch((err: { readonly data: unknown }) => err.data);

      // Assert
      expect(result).toEqual({
        code: 'PERMISSION_DENIED',
        path: `${ctx.layout.gitDir}/${DENIED}`,
      });
    });
  });
});

describe('Given a chain of symbolic refs', () => {
  /** `refs/heads/s1` through `hops` symbolic refs down to `refs/heads/main`. */
  const seedChain = async (hops: number): Promise<Seeded> => {
    const seeded = await seedLongName('refs/heads/side' as RefName);
    const { fs, layout } = seeded.ctx;
    for (let hop = 1; hop <= hops; hop += 1) {
      const target = hop === hops ? 'main' : `s${hop + 1}`;
      await fs.writeUtf8(`${layout.gitDir}/refs/heads/s${hop}`, `ref: refs/heads/${target}\n`);
    }
    return seeded;
  };

  describe('When its first ref is resolved as a listed ref', () => {
    it.each([
      { hops: MAX_SYMBOLIC_REF_DEPTH, isRead: true },
      { hops: MAX_SYMBOLIC_REF_DEPTH + 1, isRead: false },
    ])('Then $hops hops are read as any ref is read: $isRead', async ({ hops, isRead }) => {
      // Arrange
      const { ctx, main } = await seedChain(hops);
      const sut = resolveListedRef;

      // Act
      const result = await sut(ctx, 'refs/heads/s1' as RefName);

      // Assert
      expect(result).toBe(isRead ? main : undefined);
      expect(await resolveRefForReading(ctx, 'refs/heads/s1' as RefName)).toBe(result);
    });
  });
});

describe('Given an id stored outside the refs', () => {
  describe('When a name that climbs to it is resolved as a listed ref', () => {
    it('Then the name is refused', async () => {
      // Arrange
      const { ctx, main } = await seedLongName('refs/heads/side' as RefName);
      const name = 'refs/heads/../../outside' as RefName;
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/outside`, `${main}\n`);
      const sut = resolveListedRef;

      // Act
      const result = await sut(ctx, name).catch((err: { readonly data: unknown }) => err.data);

      // Assert
      expect(result).toEqual({ code: 'INVALID_REF', reason: 'ref name must not contain ..' });
    });
  });
});

describe('Given a loose ref whose read fails for a reason git does not fold', () => {
  const failure = new Error('device lost');

  /** `refs/heads/main` failing, and the remote HEAD pointing at it. */
  const seedFailing = async (): Promise<Context> => {
    const { ctx } = await seedLongName('refs/heads/side' as RefName);
    const { gitDir } = ctx.layout;
    await ctx.fs.writeUtf8(`${gitDir}/${ORIGIN_HEAD}`, 'ref: refs/heads/main\n');
    return failingAt(ctx, `${gitDir}/refs/heads/main`, failure);
  };

  describe('When a symbolic ref that points at it is resolved as a listed ref', () => {
    it('Then the failure stays', async () => {
      // Arrange
      const ctx = await seedFailing();
      const sut = resolveListedRef;

      // Act
      const result = await sut(ctx, ORIGIN_HEAD).catch((err: unknown) => err);

      // Assert
      expect(result).toBe(failure);
    });
  });

  describe('When the roots of the commit graph are read', () => {
    it('Then the failure stays', async () => {
      // Arrange
      const ctx = await seedFailing();
      const sut = commitGraphRoots;

      // Act
      const result = await sut(ctx).catch((err: unknown) => err);

      // Assert
      expect(result).toBe(failure);
    });
  });
});

describe('Given a listed ref that is broken itself', () => {
  const BAD = 'refs/heads/bad' as RefName;

  const seedBroken = async (): Promise<Context> => {
    const { ctx } = await seedLongName('refs/heads/side' as RefName);
    await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/${BAD}`, 'garbage\n');
    return ctx;
  };

  describe('When every ref is listed as commits', () => {
    it('Then the walk dies on it, as git does', async () => {
      // Arrange
      const ctx = await seedBroken();
      const sut = revList;

      // Act
      const result = await sut(ctx, { all: true }).catch(
        (err: { readonly data: unknown }) => err.data,
      );

      // Assert
      expect(result).toMatchObject({ code: 'OBJECT_NOT_FOUND', id: BAD });
    });
  });

  describe('When a bundle of every ref is created', () => {
    it('Then the refusal names it', async () => {
      // Arrange
      const ctx = await seedBroken();
      const sut = bundleCreate;

      // Act
      const result = await sut(ctx, { all: true }).catch(
        (err: { readonly data: unknown }) => err.data,
      );

      // Assert
      expect(result).toEqual({ code: 'INVALID_REF', reason: `${BAD} is broken` });
    });
  });
});
