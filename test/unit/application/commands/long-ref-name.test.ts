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
import { readRefCandidate } from '../../../../src/application/primitives/resolve-ref.js';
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
