import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { createRefStore } from '../../../../src/application/primitives/ref-store.js';
import { pathTooLong, permissionDenied } from '../../../../src/domain/error.js';
import { encodeEscaped } from '../../../../src/domain/objects/encoding.js';
import type { ObjectId, RefName } from '../../../../src/domain/objects/object-id.js';
import type { Context } from '../../../../src/ports/context.js';
import { buildSeededContext, withNameLimit } from './fixtures.js';
import { withReftableStorage } from './reftable-fixtures.js';

const ID = 'a'.repeat(40) as ObjectId;
const SEED = 20_260_102;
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
  const NAME = 'refs/heads/moved' as RefName;

  describe('When it is resolved as a listed name', () => {
    it('Then the refusal stays, for the packed value is stale', async () => {
      // Arrange
      const ctx = await packedContext(NAME);
      const loose = `${ctx.layout.gitDir}/${NAME}`;
      await ctx.fs.writeUtf8(loose, `${'b'.repeat(40)}\n`);
      const sut = createRefStore(refusing(ctx, loose, pathTooLong));

      // Act
      const result = await errorOf(sut.resolveListed(NAME));

      // Assert
      expect(result).toEqual({ code: 'PATH_TOO_LONG', path: loose });
    });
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

describe('Given a packed name of any shape, on a file system with a longest component', () => {
  describe('When it is resolved as a listed name', () => {
    it('Then it holds the value the list shows', async () => {
      // Arrange
      const component = fc
        .record({ length: fc.integer({ min: 1, max: 400 }), isRaw: fc.boolean() })
        .map(({ length, isRaw }) => `${'x'.repeat(length)}${isRaw ? '\uDCFF' : ''}`);
      const names = fc
        .array(component, { minLength: 1, maxLength: 5 })
        .map((components) => `refs/heads/${components.join('/')}`);

      // Act + Assert
      await fc.assert(
        fc.asyncProperty(names, async (name) => {
          const sut = createRefStore(await packedContext(name));
          const result = await sut.resolveListed(name as RefName);
          expect(await sut.listRefs('refs/' as RefName)).toEqual([{ name, value: result }]);
        }),
        { seed: SEED, numRuns: 50 },
      );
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
