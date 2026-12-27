import { describe, expect, it } from 'vitest';
import { createRefStore } from '../../../../src/application/primitives/ref-store.js';
import { pathTooLong, permissionDenied } from '../../../../src/domain/error.js';
import { encodeEscaped } from '../../../../src/domain/objects/encoding.js';
import type { ObjectId, RefName } from '../../../../src/domain/objects/object-id.js';
import type { Context } from '../../../../src/ports/context.js';
import { buildSeededContext, withNameLimit, withoutRawBytes } from './fixtures.js';
import { withReftableStorage } from './reftable-fixtures.js';

const ID = 'a'.repeat(40) as ObjectId;
const LONG = 'x'.repeat(300);
const PACKED = { kind: 'direct', id: ID };

const errorOf = (read: Promise<unknown>): Promise<unknown> =>
  read.then(
    () => 'resolved',
    (err: { readonly data: unknown }) => err.data,
  );

/** A repository that packs `name`, on a file system with a longest component. */
const packedContext = async (name: string): Promise<Context> => {
  const ctx = await buildSeededContext();
  await ctx.fs.mkdir(`${ctx.layout.gitDir}/refs/heads`);
  await ctx.fs.write(`${ctx.layout.gitDir}/packed-refs`, encodeEscaped(`${ID} ${name}\n`));
  return withNameLimit(ctx);
};

/** `base` whose `lstat` probe of `path` fails with `refusal`. */
const refusing = (base: Context, path: string, refusal: (path: string) => Error): Context => ({
  ...base,
  fs: new Proxy(base.fs, {
    get: (target, key) => {
      const member: unknown = Reflect.get(target, key);
      if (typeof member !== 'function') return member;
      return (...args: ReadonlyArray<unknown>) =>
        args[0] === path ? Promise.reject(refusal(path)) : member.apply(target, args);
    },
  }),
});

describe('Given a packed name whose loose path is too long', () => {
  const NAMES = [
    { label: 'a long component above a raw byte', name: `refs/heads/${LONG}/\uDCFF` },
    { label: 'a long last component', name: `refs/heads/${LONG}` },
    { label: 'a long component above the last', name: `refs/heads/${LONG}/b` },
  ];

  describe('When it is resolved as a listed name', () => {
    it.each(NAMES)('Then $label keeps its packed value', async ({ name }) => {
      // Arrange
      const sut = createRefStore(await packedContext(name));

      // Act
      const result = await sut.resolveListed(name as RefName);

      // Assert
      expect(result).toEqual(PACKED);
    });
  });

  describe('When it is resolved as any name', () => {
    it.each(NAMES)('Then $label refuses its path', async ({ name }) => {
      // Arrange
      const sut = createRefStore(await packedContext(name));

      // Act
      const result = await errorOf(sut.resolveDirect(name as RefName));

      // Assert
      expect(result).toMatchObject({ code: 'PATH_TOO_LONG' });
    });
  });
});

describe('Given a name whose loose path is too long and that is not packed', () => {
  describe('When it is resolved as a listed name', () => {
    it('Then the refusal of the path stays', async () => {
      // Arrange
      const sut = createRefStore(await packedContext('refs/heads/other'));

      // Act
      const result = await errorOf(sut.resolveListed(`refs/heads/${LONG}` as RefName));

      // Assert
      expect(result).toMatchObject({ code: 'PATH_TOO_LONG' });
    });
  });
});

describe('Given a packed name whose loose file is listed but too long to read', () => {
  const NAMES = [
    { label: 'plain', name: 'refs/heads/moved' as RefName },
    { label: 'raw', name: 'refs/heads/mov\uDCE9' as RefName },
  ];

  describe('When it is resolved as a listed name', () => {
    it.each(NAMES)(
      'Then the refusal of a $label name stays, for the packed value is stale',
      async ({ name }) => {
        // Arrange
        const ctx = await packedContext(name);
        const loose = `${ctx.layout.gitDir}/${name}`;
        await ctx.fs.writeUtf8(loose, `${'b'.repeat(40)}\n`);
        const sut = createRefStore(refusing(ctx, loose, pathTooLong));

        // Act
        const result = await errorOf(sut.resolveListed(name));

        // Assert
        expect(result).toEqual({ code: 'PATH_TOO_LONG', path: loose });
      },
    );
  });
});

describe('Given a packed name too long to read, beside another loose file', () => {
  const NAME = 'refs/heads/moved' as RefName;

  const besideAnother = async (): Promise<Context> => {
    const ctx = await packedContext(NAME);
    await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/heads/main`, `${'b'.repeat(40)}\n`);
    return refusing(ctx, `${ctx.layout.gitDir}/${NAME}`, pathTooLong);
  };

  describe('When it is resolved as a listed name', () => {
    it('Then the packed value answers', async () => {
      // Arrange
      const sut = createRefStore(await besideAnother());

      // Act
      const result = await sut.resolveListed(NAME);

      // Assert
      expect(result).toEqual(PACKED);
    });

    it('Then a directory that cannot be listed refuses', async () => {
      // Arrange
      const ctx = await besideAnother();
      const heads = `${ctx.layout.gitDir}/refs/heads`;
      const sut = createRefStore(refusing(ctx, heads, permissionDenied));

      // Act
      const result = await errorOf(sut.resolveListed(NAME));

      // Assert
      expect(result).toEqual({ code: 'PERMISSION_DENIED', path: heads });
    });
  });
});

describe('Given a packed name too long to read, whose directory is absent', () => {
  const NAME = 'refs/heads/gone/leaf' as RefName;

  describe('When it is resolved as a listed name', () => {
    it('Then the packed value answers', async () => {
      // Arrange
      const ctx = await packedContext(NAME);
      const sut = createRefStore(refusing(ctx, `${ctx.layout.gitDir}/${NAME}`, pathTooLong));

      // Act
      const result = await sut.resolveListed(NAME);

      // Assert
      expect(result).toEqual(PACKED);
    });
  });
});

describe('Given a packed name whose loose file the permissions refuse', () => {
  const NAME = 'refs/heads/denied' as RefName;

  describe('When it is resolved as a listed name', () => {
    it('Then the refusal stays', async () => {
      // Arrange
      const ctx = await packedContext(NAME);
      const loose = `${ctx.layout.gitDir}/${NAME}`;
      const sut = createRefStore(refusing(ctx, loose, permissionDenied));

      // Act
      const result = await errorOf(sut.resolveListed(NAME));

      // Assert
      expect(result).toEqual({ code: 'PERMISSION_DENIED', path: loose });
    });
  });
});

/** `base` whose paths lose their raw bytes, as Node writes a string that holds one. */
const losingRawBytes = (base: Context): Context => ({
  ...base,
  fs: new Proxy(base.fs, {
    get: (target, key) => {
      const member: unknown = Reflect.get(target, key);
      if (typeof member !== 'function') return member;
      return (path: string, ...rest: ReadonlyArray<unknown>) =>
        member.call(target, path.replaceAll('\uDCFF', '\uFFFD'), ...rest);
    },
  }),
});

describe('Given a packed raw name too long to read, whose lossy spelling is another loose ref', () => {
  const NAME = 'refs/heads/\uDCFF/moved' as RefName;

  describe('When it is resolved as a listed name', () => {
    it('Then the packed value answers, whatever that other ref holds', async () => {
      // Arrange
      const ctx = await packedContext(NAME);
      const { gitDir } = ctx.layout;
      await ctx.fs.writeUtf8(`${gitDir}/refs/heads/\uFFFD/moved`, `${'b'.repeat(40)}\n`);
      const sut = createRefStore(
        losingRawBytes(refusing(withoutRawBytes(ctx), `${gitDir}/refs/heads`, pathTooLong)),
      );

      // Act
      const result = await sut.resolveListed(NAME);

      // Assert
      expect(result).toEqual(PACKED);
    });
  });
});

describe('Given a loose symbolic ref whose target is no ref name', () => {
  const NAME = 'refs/remotes/origin/HEAD' as RefName;

  describe('When it is resolved as a listed name', () => {
    it.each([
      { label: 'a name git refuses', content: 'ref: refs/heads/a..b\n' },
      { label: 'no name', content: 'ref: \n' },
    ])('Then $label names nothing', async ({ content }) => {
      // Arrange
      const ctx = await buildSeededContext();
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/${NAME}`, content);
      const sut = createRefStore(ctx);

      // Act
      const result = await sut.resolveListed(NAME);

      // Assert
      expect(result).toEqual({ kind: 'missing' });
    });

    it('Then a link to a file holding one names nothing either', async () => {
      // Arrange
      const ctx = await buildSeededContext();
      const { gitDir } = ctx.layout;
      await ctx.fs.writeUtf8(`${gitDir}/outside`, 'ref: refs/heads/a..b\n');
      await ctx.fs.symlink(`${gitDir}/outside`, `${gitDir}/${NAME}`);
      const sut = createRefStore(ctx);

      // Act
      const result = await sut.resolveListed(NAME);

      // Assert
      expect(result).toEqual({ kind: 'missing' });
    });
  });
});

describe('Given a loose ref that is neither an id nor symbolic', () => {
  const NAME = 'refs/heads/bad' as RefName;

  describe('When it is resolved as a listed name', () => {
    it('Then it stays broken', async () => {
      // Arrange
      const ctx = await buildSeededContext();
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/${NAME}`, 'garbage\n');
      const sut = createRefStore(ctx);

      // Act
      const result = await errorOf(sut.resolveListed(NAME));

      // Assert
      expect(result).toEqual({ code: 'INVALID_REF', reason: `${NAME} is broken` });
    });

    it('Then a link to such a file stays broken too', async () => {
      // Arrange
      const ctx = await buildSeededContext();
      const { gitDir } = ctx.layout;
      await ctx.fs.writeUtf8(`${gitDir}/outside`, 'garbage\n');
      await ctx.fs.symlink(`${gitDir}/outside`, `${gitDir}/${NAME}`);
      const sut = createRefStore(ctx);

      // Act
      const result = await errorOf(sut.resolveListed(NAME));

      // Assert
      expect(result).toMatchObject({ code: 'INVALID_REF' });
    });
  });
});

const SIBLING = 'refs/remotes/o/old' as RefName;
const TOO_LONG = `refs/remotes/o/${LONG}` as RefName;

/** Both refs in `packed-refs` and in no directory: the shape a clone or a gc leaves. */
const packedTracking = async (): Promise<Context> => {
  const ctx = await buildSeededContext();
  await ctx.fs.writeUtf8(
    `${ctx.layout.gitDir}/packed-refs`,
    `# pack-refs with: peeled fully-peeled sorted \n${ID} ${SIBLING}\n${ID} ${TOO_LONG}\n`,
  );
  return withNameLimit(ctx);
};

const deletionOf = (name: RefName) => ({ kind: 'delete', name }) as const;

describe('Given packed refs in no directory, one of them too long for a path', () => {
  describe('When both are deleted', () => {
    it.each([
      { label: 'last', names: [SIBLING, TOO_LONG] },
      { label: 'first', names: [TOO_LONG, SIBLING] },
    ])('Then the long one, met $label, refuses and both stay', async ({ names }) => {
      // Arrange
      const ctx = await packedTracking();
      const { gitDir } = ctx.layout;
      const before = await ctx.fs.readUtf8(`${gitDir}/packed-refs`);
      const sut = createRefStore(ctx);

      // Act
      const result = await errorOf(sut.applyRefUpdates(names.map(deletionOf)));

      // Assert
      expect(result).toMatchObject({ code: 'PATH_TOO_LONG' });
      expect(await ctx.fs.readUtf8(`${gitDir}/packed-refs`)).toBe(before);
      expect(await ctx.fs.exists(`${gitDir}/packed-refs.lock`)).toBe(false);
      expect(await ctx.fs.exists(`${gitDir}/refs/remotes/o`)).toBe(false);
    });
  });
});

describe('Given a packed ref whose directory cannot be created', () => {
  describe('When it is deleted', () => {
    it('Then the refusal comes before packed-refs changes', async () => {
      // Arrange
      const base = await packedTracking();
      const lock = `${base.layout.gitDir}/${SIBLING}.lock`;
      const ctx = refusing(base, lock, permissionDenied);
      const before = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/packed-refs`);
      const sut = createRefStore(ctx);

      // Act
      const result = await errorOf(sut.applyRefUpdates([deletionOf(SIBLING)]));

      // Assert
      expect(result).toEqual({ code: 'PERMISSION_DENIED', path: lock });
      expect(await ctx.fs.readUtf8(`${ctx.layout.gitDir}/packed-refs`)).toBe(before);
    });
  });
});

describe('Given a packed ref too long for a path, beside an empty directory', () => {
  describe('When its deletion is refused', () => {
    it('Then the directory that was there stays', async () => {
      // Arrange
      const ctx = await packedTracking();
      const dir = `${ctx.layout.gitDir}/refs/remotes/o`;
      await ctx.fs.mkdir(dir);
      const sut = createRefStore(ctx);

      // Act
      const result = await errorOf(sut.applyRefUpdates([deletionOf(TOO_LONG)]));

      // Assert
      expect(result).toMatchObject({ code: 'PATH_TOO_LONG' });
      expect(await ctx.fs.exists(dir)).toBe(true);
    });
  });
});

describe('Given a reftable repository that holds a name too long for a path', () => {
  describe('When it is resolved as a listed name', () => {
    it('Then the table answers', async () => {
      // Arrange
      const name = `refs/heads/${LONG}` as RefName;
      const sut = createRefStore(
        await withReftableStorage(withNameLimit(await buildSeededContext())),
      );
      await sut.applyRefUpdates([{ kind: 'set', name, id: ID }]);

      // Act
      const result = await sut.resolveListed(name);

      // Assert
      expect(result).toEqual(PACKED);
    });
  });
});
