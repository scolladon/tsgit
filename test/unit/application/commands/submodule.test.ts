import { describe, expect, it } from 'vitest';
import { submoduleList } from '../../../../src/application/commands/submodule.js';
import { __resetConfigCacheForTests } from '../../../../src/application/primitives/config-read.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import { writeTree } from '../../../../src/application/primitives/write-tree.js';
import { TsgitError } from '../../../../src/domain/error.js';
import type { Blob, ObjectId, TreeEntry } from '../../../../src/domain/objects/index.js';
import { FILE_MODE } from '../../../../src/domain/objects/index.js';
import { treeEntry } from '../../../../src/domain/objects/tree.js';
import type { Context } from '../../../../src/ports/context.js';
import { buildSeededContext } from '../primitives/fixtures.js';
import { seedIndex } from './add-index-fixtures.js';

const FAKE_COMMIT = '1111111111111111111111111111111111111111' as ObjectId;
const FAKE_COMMIT_NESTED = '2222222222222222222222222222222222222222' as ObjectId;

const writeBlobText = async (ctx: Context, text: string): Promise<ObjectId> =>
  writeObject(ctx, {
    type: 'blob',
    content: new TextEncoder().encode(text),
    id: '' as ObjectId,
  } satisfies Blob);

const writeRoot = async (
  ctx: Context,
  gitmodulesText: string | undefined,
  gitlinks: ReadonlyArray<{ readonly name: string; readonly id: ObjectId }>,
): Promise<ObjectId> => {
  const entries: TreeEntry[] = [];
  if (gitmodulesText !== undefined) {
    const blobId = await writeBlobText(ctx, gitmodulesText);
    entries.push(treeEntry(FILE_MODE.REGULAR, '.gitmodules', blobId));
  }
  for (const g of gitlinks) {
    entries.push(treeEntry(FILE_MODE.GITLINK, g.name, g.id));
  }
  return writeTree(ctx, entries);
};

const writeCommit = async (ctx: Context, treeId: ObjectId): Promise<ObjectId> =>
  writeObject(ctx, {
    type: 'commit',
    id: '' as ObjectId,
    data: {
      tree: treeId,
      parents: [],
      author: {
        name: 'Ada',
        email: 'ada@example.com',
        timestamp: 1_700_000_000,
        timezoneOffset: '+0000',
      },
      committer: {
        name: 'Ada',
        email: 'ada@example.com',
        timestamp: 1_700_000_000,
        timezoneOffset: '+0000',
      },
      message: 'seed',
      extraHeaders: [],
    },
  });

const seedRepoWithHead = async (
  gitmodulesText: string | undefined,
  gitlinks: ReadonlyArray<{ readonly name: string; readonly id: ObjectId }>,
): Promise<{ readonly ctx: Context; readonly commit: ObjectId; readonly tree: ObjectId }> => {
  __resetConfigCacheForTests();
  const ctx = await buildSeededContext();
  const tree = await writeRoot(ctx, gitmodulesText, gitlinks);
  const commit = await writeCommit(ctx, tree);
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, `${commit}\n`);
  return { ctx, commit, tree };
};

describe('commands/submodule', () => {
  describe('Given a repo with one submodule', () => {
    describe('When submodules()', () => {
      it('Then returns the entry', async () => {
        // Arrange
        const text = '[submodule "foo"]\n\tpath = foo\n\turl = https://e/foo.git\n';
        const { ctx } = await seedRepoWithHead(text, [{ name: 'foo', id: FAKE_COMMIT }]);

        // Act
        const result = await submoduleList(ctx);

        // Assert
        expect(result.entries).toEqual([
          {
            name: 'foo',
            path: 'foo',
            url: 'https://e/foo.git',
            commit: FAKE_COMMIT,
            depth: 0,
          },
        ]);
      });
    });
  });

  describe('Given submodule.foo.active holds a value git refuses', () => {
    describe('When submodules()', () => {
      it('Then throws CONFIG_BAD_BOOLEAN_VALUE naming submodule.foo.active', async () => {
        // Arrange — writeObject (in seedRepoWithHead) reads config eagerly for the
        // compression level, so the cache must be reset after this override write.
        const text = '[submodule "foo"]\n\tpath = foo\n\turl = https://e/foo.git\n';
        const { ctx } = await seedRepoWithHead(text, [{ name: 'foo', id: FAKE_COMMIT }]);
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[submodule "foo"]\n\tactive = maybe\n',
        );
        __resetConfigCacheForTests();

        // Act
        let caught: unknown;
        try {
          await submoduleList(ctx);
        } catch (err) {
          caught = err;
        }

        // Assert — each field individually (mutation-resistant)
        expect(caught).toBeInstanceOf(TsgitError);
        const data = (caught as TsgitError).data as {
          code: string;
          key: string;
          value: string;
          source: string;
        };
        expect(data.code).toBe('CONFIG_BAD_BOOLEAN_VALUE');
        expect(data.key).toBe('submodule.foo.active');
        expect(data.value).toBe('maybe');
        expect(data.source).toMatch(/\/config$/);
      });
    });
  });

  describe('Given a subsectionless [submodule] active holds a value git refuses', () => {
    describe('When submodules()', () => {
      it('Then no refusal — git ignores the subsectionless form of this per-instance key', async () => {
        // Arrange
        const text = '[submodule "foo"]\n\tpath = foo\n\turl = https://e/foo.git\n';
        const { ctx } = await seedRepoWithHead(text, [{ name: 'foo', id: FAKE_COMMIT }]);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[submodule]\n\tactive = maybe\n');
        __resetConfigCacheForTests();

        // Act
        const result = await submoduleList(ctx);

        // Assert
        expect(result.entries).toHaveLength(1);
      });
    });
  });

  describe('Given submodule.foo.active holds a value git accepts', () => {
    describe('When submodules()', () => {
      it('Then returns the entry — the guard no-ops on a valid value', async () => {
        // Arrange
        const text = '[submodule "foo"]\n\tpath = foo\n\turl = https://e/foo.git\n';
        const { ctx } = await seedRepoWithHead(text, [{ name: 'foo', id: FAKE_COMMIT }]);
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[submodule "foo"]\n\tactive = true\n',
        );
        __resetConfigCacheForTests();

        // Act
        const result = await submoduleList(ctx);

        // Assert
        expect(result.entries).toHaveLength(1);
      });
    });
  });

  describe('Given a non-repository context (no HEAD)', () => {
    describe('When submodules()', () => {
      it('Then throws NOT_A_REPOSITORY', async () => {
        // Arrange
        __resetConfigCacheForTests();
        const ctx = await buildSeededContext();
        // No HEAD seeded — assertRepository must reject.

        // Act + Assert
        try {
          await submoduleList(ctx);
          // Assert
          expect.fail('submodules did not throw');
        } catch (err) {
          expect(err).toBeInstanceOf(TsgitError);
          expect((err as TsgitError).data.code).toBe('NOT_A_REPOSITORY');
        }
      });
    });
  });

  describe('Given a repo with an absorbed nested submodule', () => {
    describe('When submodules() runs with a recursion option', () => {
      it.each([
        {
          label: 'recursive=true walks into the nested submodule',
          options: { recursive: true },
          expectedDepths: [0, 1],
          expectedParent: 'foo',
        },
        {
          label: 'recursive omitted yields only depth-0 entries',
          options: {},
          expectedDepths: [0],
          expectedParent: undefined,
        },
        {
          label: 'recursive=true with maxDepth=0 forwards the cap and stays at depth 0',
          options: { recursive: true, maxDepth: 0 },
          expectedDepths: [0],
          expectedParent: undefined,
        },
      ])('Then $label', async ({ options, expectedDepths, expectedParent }) => {
        // Arrange — set up an absorbed nested submodule, active and checked out.
        __resetConfigCacheForTests();
        const ctx = await buildSeededContext();
        const childGitDir = `${ctx.layout.gitDir}/modules/foo`;
        const childCtx: Context = Object.freeze({
          ...ctx,
          layout: Object.freeze({ ...ctx.layout, gitDir: childGitDir }),
        });
        const childTreeId = await writeRoot(childCtx, undefined, [
          { name: 'inner', id: FAKE_COMMIT_NESTED },
        ]);
        const childCommit = await writeCommit(childCtx, childTreeId);
        await ctx.fs.writeUtf8(`${childGitDir}/HEAD`, `${childCommit}\n`);
        await ctx.fs.mkdir(`${childGitDir}/refs`);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/foo/.git`, 'gitdir: ../.git/modules/foo\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[submodule "foo"]\n\turl = https://e/foo.git\n',
        );

        const text = '[submodule "foo"]\n\tpath = foo\n\turl = https://e/foo.git\n';
        const parentTree = await writeRoot(ctx, text, [{ name: 'foo', id: childCommit }]);
        const parentCommit = await writeCommit(ctx, parentTree);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/HEAD`, `${parentCommit}\n`);

        // Act
        const result = await submoduleList(ctx, options);

        // Assert
        expect(result.entries.map((e) => e.depth)).toEqual(expectedDepths);
        if (expectedParent !== undefined) {
          expect(result.entries[1]?.parent).toBe(expectedParent);
        }
      });
    });
  });

  describe('Given an explicit ref name', () => {
    describe('When submodules({ ref: "refs/heads/feature" })', () => {
      it('Then walks that ref', async () => {
        // Arrange
        const { ctx, commit } = await seedRepoWithHead(undefined, [
          { name: 'foo', id: FAKE_COMMIT },
        ]);
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/refs/heads/feature`, `${commit}\n`);

        // Act
        const result = await submoduleList(ctx, { ref: 'refs/heads/feature' });

        // Assert
        expect(result.entries).toHaveLength(1);
        expect(result.entries[0]?.path).toBe('foo');
      });
    });
  });

  describe('Given a ref that is an object-id-shaped string', () => {
    describe('When submodules', () => {
      it('Then coerceRef takes the ObjectId branch', async () => {
        // Arrange
        const { ctx, tree } = await seedRepoWithHead(undefined, [{ name: 'foo', id: FAKE_COMMIT }]);

        // Act — `tree` is the root tree OID directly; coerceRef must recognise it as an oid.
        const result = await submoduleList(ctx, { ref: tree });

        // Assert
        expect(result.entries).toHaveLength(1);
        expect(result.entries[0]?.path).toBe('foo');
      });
    });
  });

  describe('Given a malformed ref name', () => {
    describe('When submodules', () => {
      it('Then validateRefName rejects it', async () => {
        // Arrange
        const { ctx } = await seedRepoWithHead(undefined, []);

        // Act + Assert — refs with a literal ".." path-segment are invalid by validateRefName.
        try {
          await submoduleList(ctx, { ref: 'refs/../escape' });
          // Assert
          expect.fail('submodules did not reject the bad ref');
        } catch (err) {
          expect(err).toBeInstanceOf(TsgitError);
          expect((err as TsgitError).data.code).toBe('INVALID_REF');
        }
      });
    });
  });

  describe.each([
    {
      given: 'a .git file that names a missing directory',
      content: 'gitdir: ../nowhere\n',
      refusal: { code: 'GITFILE_NOT_A_REPOSITORY', path: 'foo/.git' },
    },
    {
      given: 'a .git file that is garbage',
      content: 'garbage\n',
      refusal: { code: 'NOT_A_REPOSITORY', path: 'foo/.git' },
    },
  ])('Given $given', ({ content, refusal }) => {
    describe('When submodules()', () => {
      it('Then it refuses', async () => {
        // Arrange
        const text = '[submodule "foo"]\n\tpath = foo\n\turl = https://e/foo.git\n';
        const { ctx } = await seedRepoWithHead(text, [{ name: 'foo', id: FAKE_COMMIT }]);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/foo/.git`, content);

        // Act
        const result = await submoduleList(ctx).catch((error: TsgitError) => error.data);

        // Assert
        expect(result).toEqual(refusal);
      });
    });
  });

  describe('Given a link at the path of a submodule', () => {
    describe('When submodules()', () => {
      it('Then it refuses the link', async () => {
        // Arrange
        const text = '[submodule "foo"]\n\tpath = foo\n\turl = https://e/foo.git\n';
        const { ctx } = await seedRepoWithHead(text, [{ name: 'foo', id: FAKE_COMMIT }]);
        await ctx.fs.symlink('elsewhere', `${ctx.layout.workDir}/foo`);

        // Act
        const result = await submoduleList(ctx).catch((error: TsgitError) => error.data);

        // Assert
        expect(result).toEqual({ code: 'SUBMODULE_PATH_IS_SYMLINK', path: 'foo' });
      });
    });
  });

  describe('Given an entry whose path is not in the work tree', () => {
    describe('When submodules()', () => {
      it('Then it is still listed', async () => {
        // Arrange
        const text = '[submodule "foo"]\n\tpath = foo\n\turl = https://e/foo.git\n';
        const { ctx } = await seedRepoWithHead(text, [{ name: 'foo', id: FAKE_COMMIT }]);

        // Act
        const result = await submoduleList(ctx);

        // Assert
        expect(result.entries.map((entry) => entry.path)).toEqual(['foo']);
      });
    });
  });
});

/** `base` with each call its file system gets for `file`. */
const watching = (base: Context, file: string) => {
  const calls: string[] = [];
  const fs = new Proxy(base.fs, {
    get: (target, key) => {
      const member: unknown = Reflect.get(target, key, target);
      if (typeof member !== 'function') return member;
      return (...args: ReadonlyArray<unknown>): unknown => {
        if (args[0] === file) calls.push(String(key));
        return Reflect.apply(member, target, args);
      };
    },
  });
  return { ctx: { ...base, fs } as Context, calls };
};

describe('commands/submodule — list beside a work tree', () => {
  const text = '[submodule "foo"]\n\tpath = foo\n\turl = u\n';
  const missing = `${text}[submodule "b"]\n\turl\n`;

  /** The index holding a gitlink at each path. */
  const indexed = (ctx: Context, paths: ReadonlyArray<string>): Promise<unknown> =>
    seedIndex(
      ctx,
      paths.map((path) => ({ path, text: path, mode: FILE_MODE.GITLINK })),
    );

  /** A gitlink at `foo`, with one `.gitmodules` recorded and another in the work tree. */
  const listed = async (
    recorded: string,
    working: string,
    staged: ReadonlyArray<string> = ['foo'],
  ): Promise<Context> => {
    const { ctx } = await seedRepoWithHead(recorded, [{ name: 'foo', id: FAKE_COMMIT }]);
    await indexed(ctx, staged);
    await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitmodules`, working);
    return ctx;
  };

  describe('Given a url without a value in the working .gitmodules alone', () => {
    describe('When submodules()', () => {
      it('Then it refuses the key', async () => {
        // Arrange
        const ctx = await listed(text, missing);
        const sut = submoduleList;

        // Act
        const result = await sut(ctx).catch((error: unknown) => error);

        // Assert
        expect((result as TsgitError).data).toEqual({
          code: 'CONFIG_MISSING_VALUE',
          key: 'submodule.b.url',
          source: '.gitmodules',
          line: 5,
        });
      });
    });
  });

  describe('Given a url without a value in the working .gitmodules and no gitlink in the index', () => {
    describe('When submodules()', () => {
      it('Then the entry of the walked tree is listed', async () => {
        // Arrange
        const ctx = await listed(text, missing, []);
        const sut = submoduleList;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.entries.map(({ path }) => path)).toEqual(['foo']);
      });
    });
  });

  describe('Given a url without a value in the recorded .gitmodules alone', () => {
    describe('When submodules()', () => {
      it('Then the rows before it are joined', async () => {
        // Arrange
        const ctx = await listed(missing, text);
        const sut = submoduleList;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.entries).toEqual([
          { name: 'foo', path: 'foo', commit: FAKE_COMMIT, depth: 0, url: 'u' },
        ]);
      });
    });
  });

  describe('Given two submodules of one repository', () => {
    describe('When submodules()', () => {
      it('Then the working file is read once', async () => {
        // Arrange
        const { ctx: base } = await seedRepoWithHead(undefined, [
          { name: 'bar', id: FAKE_COMMIT },
          { name: 'foo', id: FAKE_COMMIT },
        ]);
        const file = `${base.layout.workDir}/.gitmodules`;
        await base.fs.writeUtf8(file, text);
        await indexed(base, ['bar', 'foo']);
        const { ctx, calls } = watching(base, file);
        const sut = submoduleList;

        // Act
        await sut(ctx);

        // Assert
        expect(calls).toHaveLength(new Set(calls).size);
        expect(calls.length).toBeGreaterThan(0);
      });
    });
  });
});

/** `foo` checked out with a gitlink `inner` and a working `.gitmodules` git refuses; the index holds the paths `staged`. */
const seedNestedMissing = async (
  staged: ReadonlyArray<string>,
  stagedBelow: ReadonlyArray<string>,
): Promise<Context> => {
  __resetConfigCacheForTests();
  const ctx = await buildSeededContext();
  const { gitDir, workDir } = ctx.layout;
  const childGitDir = `${gitDir}/modules/foo`;
  const child: Context = { ...ctx, layout: { ...ctx.layout, gitDir: childGitDir } };
  const tree = await writeRoot(child, undefined, [{ name: 'inner', id: FAKE_COMMIT_NESTED }]);
  const commit = await writeCommit(child, tree);
  await ctx.fs.writeUtf8(`${childGitDir}/HEAD`, `${commit}\n`);
  await ctx.fs.mkdir(`${childGitDir}/refs`);
  await ctx.fs.writeUtf8(`${workDir}/foo/.git`, 'gitdir: ../.git/modules/foo\n');
  await ctx.fs.writeUtf8(`${workDir}/foo/.gitmodules`, '[submodule "z"]\n\turl\n');
  await ctx.fs.writeUtf8(`${gitDir}/config`, '[submodule "foo"]\n\tactive = true\n');
  const text = '[submodule "foo"]\n\tpath = foo\n\turl = u\n';
  const root = await writeRoot(ctx, text, [{ name: 'foo', id: commit }]);
  await ctx.fs.writeUtf8(`${gitDir}/HEAD`, `${await writeCommit(ctx, root)}\n`);
  const gitlinks = (paths: ReadonlyArray<string>) =>
    paths.map((path) => ({ path, text: path, mode: FILE_MODE.GITLINK }));
  await seedIndex(child, gitlinks(stagedBelow));
  await seedIndex(ctx, gitlinks(staged));
  return ctx;
};

describe('commands/submodule — list below a submodule whose .gitmodules lacks a value', () => {
  describe.each([
    { given: 'both gitlinks in their index', staged: ['foo'], below: ['inner'], refused: true },
    { given: 'the outer one gone from the index', staged: [], below: ['inner'], refused: false },
    { given: 'the inner one gone from its index', staged: ['foo'], below: [], refused: false },
  ])('Given $given', ({ staged, below, refused }) => {
    describe('When submodules() walks down', () => {
      it(`Then it ${refused ? 'refuses the key' : 'lists both'}`, async () => {
        // Arrange
        const ctx = await seedNestedMissing(staged, below);
        const sut = submoduleList;

        // Act
        const result = await sut(ctx, { recursive: true }).then(
          ({ entries }) => entries.map(({ path }) => path),
          (error: TsgitError) => error.data,
        );

        // Assert
        expect(result).toEqual(
          refused
            ? {
                code: 'CONFIG_MISSING_VALUE',
                key: 'submodule.z.url',
                source: '.gitmodules',
                line: 2,
              }
            : ['foo', 'foo/inner'],
        );
      });
    });
  });
});

describe('commands/submodule — list over names that share a path', () => {
  const rowOf = (name: string, path: string): string =>
    `[submodule "${name}"]\n\tpath = ${path}\n\turl = of-${name}\n`;

  describe.each([
    {
      given: 'two names for the path',
      text: `${rowOf('x', 'foo')}${rowOf('y', 'foo')}`,
      expected: { name: 'y', url: 'of-y' },
    },
    {
      given: 'a first name that moves away after the second took the path',
      text: `${rowOf('x', 'foo')}${rowOf('y', 'foo')}${rowOf('x', 'bar')}`,
      expected: { name: 'foo' },
    },
  ])('Given $given', ({ text, expected }) => {
    describe('When submodules()', () => {
      it('Then the entry has the name git finds there, and its path where there is none', async () => {
        // Arrange
        const { ctx } = await seedRepoWithHead(text, [{ name: 'foo', id: FAKE_COMMIT }]);
        const sut = submoduleList;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.entries).toEqual([
          { ...expected, path: 'foo', commit: FAKE_COMMIT, depth: 0 },
        ]);
      });
    });
  });
});

describe('commands/submodule — list beneath a file', () => {
  describe('Given a file at the path of a submodule', () => {
    describe('When submodules()', () => {
      it('Then the submodule is listed', async () => {
        // Arrange
        const text = '[submodule "foo"]\n\tpath = foo\n\turl = u\n';
        const { ctx } = await seedRepoWithHead(text, [{ name: 'foo', id: FAKE_COMMIT }]);
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/foo`, 'mine\n');
        const sut = submoduleList;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.entries.map(({ path }) => path)).toEqual(['foo']);
      });
    });
  });
});

describe('commands/submodule — list over a checked-out submodule', () => {
  describe('Given an active submodule whose .git file leads to its module', () => {
    describe('When submodules()', () => {
      it('Then the .git file is looked at once', async () => {
        // Arrange
        const text = '[submodule "foo"]\n\tpath = foo\n\turl = https://e/foo.git\n';
        const { ctx: base } = await seedRepoWithHead(text, [{ name: 'foo', id: FAKE_COMMIT }]);
        const { gitDir, workDir } = base.layout;
        await base.fs.writeUtf8(`${gitDir}/config`, '[submodule "foo"]\n\tactive = true\n');
        await base.fs.writeUtf8(`${workDir}/foo/.git`, 'gitdir: ../.git/modules/foo\n');
        await base.fs.writeUtf8(`${gitDir}/modules/foo/HEAD`, 'ref: refs/heads/main\n');
        await base.fs.mkdir(`${gitDir}/modules/foo/objects`);
        await base.fs.mkdir(`${gitDir}/modules/foo/refs`);
        __resetConfigCacheForTests();
        const { ctx, calls } = watching(base, `${workDir}/foo/.git`);
        const sut = submoduleList;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result.entries.map(({ name }) => name)).toEqual(['foo']);
        expect(calls).toHaveLength(new Set(calls).size);
        expect(calls.length).toBeGreaterThan(0);
      });
    });
  });
});
