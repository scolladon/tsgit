import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { createCommit } from '../../../../src/application/primitives/create-commit.js';
import { diffDriverReader } from '../../../../src/application/primitives/internal/diff-driver.js';
import { readCommitData } from '../../../../src/application/primitives/internal/read-commit-data.js';
import { computePatchId } from '../../../../src/application/primitives/patch-id.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import { writeTree } from '../../../../src/application/primitives/write-tree.js';
import { MAX_LINE_BYTES } from '../../../../src/domain/diff/index.js';
import { FILE_MODE, type FileMode } from '../../../../src/domain/objects/file-mode.js';
import type { AuthorIdentity, ObjectId, TreeEntry } from '../../../../src/domain/objects/index.js';
import { treeEntry } from '../../../../src/domain/objects/tree.js';
import type { Context } from '../../../../src/ports/context.js';
import { buildSeededContext } from './fixtures.js';

const AUTHOR: AuthorIdentity = {
  name: 'Ada',
  email: 'ada@example.com',
  timestamp: 1_700_000_000,
  timezoneOffset: '+0000',
};

const encoder = new TextEncoder();

/** Build a commit that introduces a gitlink at path `sub` with `gitlinkOid`. */
const commitGitlink = async (
  ctx: Context,
  gitlinkOid: ObjectId,
  parents: ReadonlyArray<ObjectId>,
): Promise<ObjectId> => {
  const tree = await writeTree(ctx, [treeEntry(FILE_MODE.GITLINK, 'sub', gitlinkOid)]);
  return createCommit(ctx, {
    tree,
    parents: [...parents],
    author: AUTHOR,
    committer: AUTHOR,
    message: 'c',
  });
};

interface FileSpec {
  readonly content: string | Uint8Array;
  readonly mode?: FileMode;
  /** A string is encoded as UTF-8; bytes name the tree entry as they are. */
  readonly path?: string | Uint8Array;
}

const writeText = (ctx: Context, content: string | Uint8Array): Promise<ObjectId> =>
  writeObject(ctx, {
    type: 'blob',
    id: '' as ObjectId,
    content: typeof content === 'string' ? encoder.encode(content) : content,
  });

const commitTree = async (
  ctx: Context,
  entries: ReadonlyArray<TreeEntry>,
  parents: ReadonlyArray<ObjectId>,
): Promise<ObjectId> =>
  createCommit(ctx, {
    tree: await writeTree(ctx, entries),
    parents: [...parents],
    author: AUTHOR,
    committer: AUTHOR,
    message: 'c',
  });

/** Build a commit whose tree holds `files`, each at `f` unless told otherwise. */
const commitEntries = async (
  ctx: Context,
  files: ReadonlyArray<FileSpec>,
  parents: ReadonlyArray<ObjectId>,
): Promise<ObjectId> => {
  const entries = await Promise.all(
    files.map(async ({ content, mode = FILE_MODE.REGULAR, path = 'f' }) =>
      treeEntry(mode, path, await writeText(ctx, content)),
    ),
  );
  return commitTree(ctx, entries, parents);
};

const commitEntry = (
  ctx: Context,
  file: FileSpec,
  parents: ReadonlyArray<ObjectId>,
): Promise<ObjectId> => commitEntries(ctx, [file], parents);

/** Build a commit whose single file `f` holds `content`, on `parents`. */
const commitFile = (
  ctx: Context,
  content: string,
  parents: ReadonlyArray<ObjectId>,
): Promise<ObjectId> => commitEntry(ctx, { content }, parents);

/** The patch-ids of two changes made to the same base, `x\n`. */
const idsOfSiblings = async (
  ctx: Context,
  one: FileSpec,
  other: FileSpec,
): Promise<readonly [string, string]> => {
  const base = await commitFile(ctx, 'x\n', []);
  const first = await commitEntry(ctx, one, [base]);
  const second = await commitEntry(ctx, other, [base]);
  return [await computePatchId(ctx, first), await computePatchId(ctx, second)];
};

const latin1 = (text: string): Uint8Array => Uint8Array.from(text, (c) => c.charCodeAt(0));

/** Build a commit whose single file lives at `dir/f` (one level of nesting). */
const commitNestedFile = async (
  ctx: Context,
  content: string,
  parents: ReadonlyArray<ObjectId>,
): Promise<ObjectId> => {
  const blob = await writeObject(ctx, {
    type: 'blob',
    id: '' as ObjectId,
    content: encoder.encode(content),
  });
  const subtree = await writeTree(ctx, [treeEntry(FILE_MODE.REGULAR, 'f', blob)]);
  const tree = await writeTree(ctx, [treeEntry(FILE_MODE.DIRECTORY, 'dir', subtree)]);
  return createCommit(ctx, {
    tree,
    parents: [...parents],
    author: AUTHOR,
    committer: AUTHOR,
    message: 'c',
  });
};

/** A context whose work tree and repository config hold `attributes` and `config`. */
const contextWith = async (attributes: string, config = ''): Promise<Context> => {
  const ctx = await buildSeededContext();
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, attributes);
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, config);
  return ctx;
};

/** The patch ids of one last-line edit, made to two bases that differ far above it. */
const idsOfOneEdit = async (
  ctx: Context,
  head: string,
  path = 'f',
): Promise<readonly [string, string]> => {
  const idOn = async (first: string): Promise<string> => {
    const content = (last: string): string => `${first}\n${head}\n3\n4\n5\n6\n${last}\n`;
    const base = await commitEntry(ctx, { content: content('7'), path }, []);
    const edit = await commitEntry(ctx, { content: content('edit'), path }, [base]);
    return computePatchId(ctx, edit);
  };
  return [await idOn('1'), await idOn('moved')];
};

describe('computePatchId', () => {
  describe('Given a file holding a NUL under the attribute `diff`', () => {
    describe('When one edit is made to two bases', () => {
      it('Then the patch-ids are equal', async () => {
        // Arrange
        const ctx = await contextWith('f diff\n');
        const sut = idsOfOneEdit;

        // Act
        const [result, other] = await sut(ctx, 'a\0');

        // Assert
        expect(result).toBe(other);
      });
    });
  });
  describe.each([
    { label: 'the attribute `-diff`', attributes: 'f -diff\n', config: '' },
    {
      label: 'a size above core.bigFileThreshold',
      attributes: '',
      config: '[core]\n\tbigFileThreshold = 4\n',
    },
  ])('Given a text file with $label', ({ attributes, config }) => {
    describe('When one edit is made to two bases', () => {
      it('Then the patch-ids differ', async () => {
        // Arrange
        const ctx = await contextWith(attributes, config);
        const sut = idsOfOneEdit;

        // Act
        const [result, other] = await sut(ctx, '2');

        // Assert
        expect(result).not.toBe(other);
      });
    });
  });

  describe.each(['^(.*)$', '('])('Given a driver whose xfuncname is %j', (pattern) => {
    describe('When one edit is made to two bases', () => {
      it('Then both patch-ids are the one computed without it', async () => {
        // Arrange
        const plain = await contextWith('f diff=a\n');
        const ctx = await contextWith('f diff=a\n', `[diff "a"]\n\txfuncname = ${pattern}\n`);
        const [expected] = await idsOfOneEdit(plain, 'head');
        const sut = idsOfOneEdit;

        // Act
        const result = await sut(ctx, 'head');

        // Assert
        expect(result).toEqual([expected, expected]);
      });
    });
  });

  describe('Given a default driver whose xfuncname git cannot compile', () => {
    describe('When a symlink turns into a file', () => {
      it('Then the patch-id is the one computed without it', async () => {
        // Arrange
        const idOfTurn = async (ctx: Context): Promise<string> => {
          const link = { content: 'x', mode: FILE_MODE.SYMLINK };
          const base = await commitEntry(ctx, link, []);
          return computePatchId(ctx, await commitEntry(ctx, { content: 'one\n' }, [base]));
        };
        const expected = await idOfTurn(await contextWith(''));
        const ctx = await contextWith('', '[diff "default"]\n\txfuncname = (\n');
        const sut = idOfTurn;

        // Act
        const result = await sut(ctx);

        // Assert
        expect(result).toBe(expected);
      });
    });
  });

  describe('Given an attribute on the real name of a path holding a space', () => {
    describe('When one edit of a file holding a NUL is made to two bases', () => {
      it('Then the patch-ids are equal', async () => {
        // Arrange
        const ctx = await contextWith('"a b" diff\n');
        const sut = idsOfOneEdit;

        // Act
        const [result, other] = await sut(ctx, 'a\0', 'a b');

        // Assert
        expect(result).toBe(other);
      });
    });
  });

  // Text that differs only in whitespace collides; only the object ids can tell these apart.
  describe.each(['add', 'delete'] as const)(
    'Given diff.default.binary and a text driver that knows the path, on the %s of it',
    (kind) => {
      describe('When patch-ids of contents differing in whitespace are computed', () => {
        it('Then the patch-ids differ', async () => {
          // Arrange
          const ctx = await contextWith('f diff=python\n', '[diff "default"]\n\tbinary = true\n');
          const empty = await commitTree(ctx, [], []);
          const idOf = async (content: string): Promise<string> => {
            const full = await commitFile(ctx, content, []);
            const commit =
              kind === 'add'
                ? await commitFile(ctx, content, [empty])
                : await commitTree(ctx, [], [full]);
            return computePatchId(ctx, commit);
          };
          const sut = idOf;

          // Act
          const result = await sut('a b\n');
          const other = await sut('a\tb\n');

          // Assert
          expect(result).not.toBe(other);
        });
      });
    },
  );

  describe.each([
    { side: 'old', oldMode: FILE_MODE.REGULAR, newMode: FILE_MODE.SYMLINK },
    { side: 'new', oldMode: FILE_MODE.SYMLINK, newMode: FILE_MODE.REGULAR },
  ])(
    'Given a type change whose $side side alone is binary by the attribute `-diff`',
    ({ side, oldMode, newMode }) => {
      describe('When patch-ids of binary contents differing in whitespace are computed', () => {
        it('Then the patch-ids differ', async () => {
          // Arrange
          const ctx = await contextWith('f -diff\n');
          const idOf = async (content: string): Promise<string> => {
            const contentOn = (here: string): string => (side === here ? content : 't\n');
            const base = await commitEntry(ctx, { content: contentOn('old'), mode: oldMode }, []);
            const change = await commitEntry(ctx, { content: contentOn('new'), mode: newMode }, [
              base,
            ]);
            return computePatchId(ctx, change);
          };
          const sut = idOf;

          // Act
          const result = await sut('a b\n');
          const other = await sut('a\tb\n');

          // Assert
          expect(result).not.toBe(other);
        });
      });
    },
  );

  describe.each([
    { attributes: 'f -diff\n', verdict: 'differ', isEqual: false },
    { attributes: '', verdict: 'are equal', isEqual: true },
  ])(
    'Given an empty file turned into a symlink under the attributes "$attributes"',
    ({ attributes, verdict, isEqual }) => {
      describe('When patch-ids of targets differing in a space are computed', () => {
        it(`Then the patch-ids ${verdict}`, async () => {
          // Arrange
          const ctx = await contextWith(attributes);
          const base = await commitEntry(ctx, { content: '' }, []);
          const idOf = async (target: string): Promise<string> => {
            const link = { content: target, mode: FILE_MODE.SYMLINK };
            return computePatchId(ctx, await commitEntry(ctx, link, [base]));
          };
          const sut = idOf;

          // Act
          const result = await sut('a b');
          const other = await sut('ab');

          // Assert
          expect(result === other).toBe(isEqual);
        });
      });
    },
  );

  describe('Given the same change with identical context at different line offsets, When patch-ids are computed', () => {
    it('Then the patch-ids are equal (hunk line numbers are ignored)', async () => {
      // Arrange — both change `target` -> CHANGED with the SAME 3-line context
      // (c1/c2/c3 above, d1/d2/d3 below); the second is pushed four lines lower by
      // padding that sits OUTSIDE the context window, so only the @@ offset differs.
      const ctx = await buildSeededContext();
      const baseA = await commitFile(ctx, 'c1\nc2\nc3\ntarget\nd1\nd2\nd3\n', []);
      const cA = await commitFile(ctx, 'c1\nc2\nc3\nCHANGED\nd1\nd2\nd3\n', [baseA]);
      const baseB = await commitFile(ctx, 'p1\np2\np3\np4\nc1\nc2\nc3\ntarget\nd1\nd2\nd3\n', []);
      const cB = await commitFile(ctx, 'p1\np2\np3\np4\nc1\nc2\nc3\nCHANGED\nd1\nd2\nd3\n', [
        baseB,
      ]);

      // Act
      const result = await computePatchId(ctx, cA);
      const other = await computePatchId(ctx, cB);

      // Assert
      expect(result).toBe(other);
    });
  });

  describe('Given two commits introducing different changes, When patch-ids are computed', () => {
    it('Then the patch-ids differ', async () => {
      // Arrange
      const ctx = await buildSeededContext();
      const base = await commitFile(ctx, 'l1\nl2\nl3\n', []);
      const cA = await commitFile(ctx, 'l1\nCHANGED\nl3\n', [base]);
      const cB = await commitFile(ctx, 'l1\nOTHER\nl3\n', [base]);

      // Act
      const result = await computePatchId(ctx, cA);
      const other = await computePatchId(ctx, cB);

      // Assert
      expect(result).not.toBe(other);
    });
  });

  describe('Given the same logical change, When the patch-id is recomputed', () => {
    it('Then recomputing yields a stable, identical id', async () => {
      // Arrange
      const ctx = await buildSeededContext();
      const base = await commitFile(ctx, 'a\nb\n', []);
      const c = await commitFile(ctx, 'a\nb\nc\n', [base]);

      // Act
      const first = await computePatchId(ctx, c);
      const second = await computePatchId(ctx, c);

      // Assert
      expect(first).toBe(second);
    });
  });

  describe('Given a commit that changes a file inside a sub-directory, When the patch-id is computed', () => {
    it('Then it is a stable, computable id (the nested diff recurses)', async () => {
      // Arrange — previously threw UNEXPECTED_OBJECT_TYPE: the non-recursive
      // diff surfaced `dir` as a tree-oid change that materialise then readBlob'd.
      const ctx = await buildSeededContext();
      const base = await commitNestedFile(ctx, 'a\nb\n', []);
      const c = await commitNestedFile(ctx, 'a\nb\nc\n', [base]);

      // Act
      const first = await computePatchId(ctx, c);
      const second = await computePatchId(ctx, c);

      // Assert
      expect(first).toMatch(/^[0-9a-f]+$/);
      expect(first).toBe(second);
    });
  });

  describe('Given the same nested change on two different bases, When patch-ids are computed', () => {
    it('Then the patch-ids are equal (recursion preserves equivalence)', async () => {
      // Arrange — identical `dir/f` edit, pushed to different line offsets by
      // out-of-context padding; only the @@ offset differs, so ids must collide.
      const ctx = await buildSeededContext();
      const baseA = await commitNestedFile(ctx, 'c1\nc2\nc3\ntarget\nd1\nd2\nd3\n', []);
      const cA = await commitNestedFile(ctx, 'c1\nc2\nc3\nCHANGED\nd1\nd2\nd3\n', [baseA]);
      const baseB = await commitNestedFile(
        ctx,
        'p1\np2\np3\np4\nc1\nc2\nc3\ntarget\nd1\nd2\nd3\n',
        [],
      );
      const cB = await commitNestedFile(ctx, 'p1\np2\np3\np4\nc1\nc2\nc3\nCHANGED\nd1\nd2\nd3\n', [
        baseB,
      ]);

      // Act
      const result = await computePatchId(ctx, cA);
      const other = await computePatchId(ctx, cB);

      // Assert
      expect(result).toBe(other);
    });
  });

  describe('Given a root commit (no parent), When the patch-id is computed', () => {
    it('Then the patch-id is computed against the empty tree', async () => {
      // Arrange
      const ctx = await buildSeededContext();
      const root = await commitFile(ctx, 'hello\n', []);
      const rootOther = await commitFile(ctx, 'goodbye\n', []);

      // Act
      const result = await computePatchId(ctx, root);

      // Assert — a non-empty hex digest, distinct from a different root's
      expect(result).toMatch(/^[0-9a-f]+$/);
      expect(result).not.toBe(await computePatchId(ctx, rootOther));
    });
  });

  describe('Given a commit made a shallow boundary via .git/shallow, When the patch-id is computed', () => {
    it('Then it equals a root commit introducing the identical content (masked to the empty tree)', async () => {
      // Arrange
      const ctx = await buildSeededContext();
      const base = await commitFile(ctx, 'l1\nl2\n', []);
      const c = await commitFile(ctx, 'l1\nl2\nl3\n', [base]);
      await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/shallow`, `${c}\n`);
      const root = await commitFile(ctx, 'l1\nl2\nl3\n', []);

      // Act
      const boundaryId = await computePatchId(ctx, c);
      const rootId = await computePatchId(ctx, root);

      // Assert
      expect(boundaryId).toBe(rootId);
    });
  });

  describe('Given two commits introducing the same submodule pointer, When patch-ids are computed', () => {
    it('Then the patch-ids are equal (Subproject commit line is stable in the equivalence key)', async () => {
      // Arrange — both commits introduce the same gitlink oid at path `sub`
      // on top of the same empty-tree base; the gitlink oid need not exist as
      // a real object because materialiseOne synthesizes without reading it.
      const ctx = await buildSeededContext();
      const base = await commitFile(ctx, 'seed\n', []);
      // Use a fixed arbitrary gitlink oid (40 hex chars); writeTree accepts
      // without validating the target object exists.
      const gitlinkOid = '1'.repeat(40) as ObjectId;
      const cA = await commitGitlink(ctx, gitlinkOid, [base]);
      const cB = await commitGitlink(ctx, gitlinkOid, [base]);

      // Act
      const result = await computePatchId(ctx, cA);
      const other = await computePatchId(ctx, cB);

      // Assert — same pointer → same patch-id
      expect(result).toBe(other);
    });
  });

  describe('Given two commits introducing different submodule pointers, When patch-ids are computed', () => {
    it('Then the patch-ids differ (oid-bearing Subproject commit line distinguishes them)', async () => {
      // Arrange — two different gitlink oids; both commits are otherwise
      // identical (same base, same path `sub`).
      const ctx = await buildSeededContext();
      const base = await commitFile(ctx, 'seed\n', []);
      const gitlinkOidA = '1'.repeat(40) as ObjectId;
      const gitlinkOidB = '2'.repeat(40) as ObjectId;
      const cA = await commitGitlink(ctx, gitlinkOidA, [base]);
      const cB = await commitGitlink(ctx, gitlinkOidB, [base]);

      // Act
      const result = await computePatchId(ctx, cA);
      const other = await computePatchId(ctx, cB);

      // Assert — different pointers → different patch-ids
      expect(result).not.toBe(other);
    });
  });

  describe('Given two root commits that add the same path with different binary content, When patch-ids are computed', () => {
    it('Then the patch-ids differ (the blob oids fold into the binary equivalence key)', async () => {
      // Arrange — identical path `f`, both binary (a NUL byte); the rendered patch is
      // just "Binary files … differ" for both, so only the folded oid distinguishes them.
      const ctx = await buildSeededContext();
      const cA = await commitFile(ctx, 'BIN\0AAAA', []);
      const cB = await commitFile(ctx, 'BIN\0BBBB', []);

      // Act
      const result = await computePatchId(ctx, cA);
      const other = await computePatchId(ctx, cB);

      // Assert
      expect(result).not.toBe(other);
    });
  });

  describe('Given two root commits that add the same path with identical binary content, When patch-ids are computed', () => {
    it('Then the patch-ids are equal (identical binary content folds to the same key)', async () => {
      // Arrange
      const ctx = await buildSeededContext();
      const cA = await commitFile(ctx, 'BIN\0SAME', []);
      const cB = await commitFile(ctx, 'BIN\0SAME', []);

      // Act
      const result = await computePatchId(ctx, cA);
      const other = await computePatchId(ctx, cB);

      // Assert
      expect(result).toBe(other);
    });
  });

  describe('Given two commits that modify a binary file to different content on the same base, When patch-ids are computed', () => {
    it('Then the patch-ids differ (the new blob oid folds into the key)', async () => {
      // Arrange — a shared binary base, then divergent binary content; the rendered
      // patch is identical ("Binary files … differ"), so only the new oid distinguishes.
      const ctx = await buildSeededContext();
      const base = await commitFile(ctx, 'BIN\0BASE', []);
      const cA = await commitFile(ctx, 'BIN\0AAAA', [base]);
      const cB = await commitFile(ctx, 'BIN\0BBBB', [base]);

      // Act
      const result = await computePatchId(ctx, cA);
      const other = await computePatchId(ctx, cB);

      // Assert
      expect(result).not.toBe(other);
    });
  });

  describe('Given two commits whose diffs differ only by intra-line whitespace, When patch-ids are computed', () => {
    it('Then the patch-ids are equal (intra-line whitespace is stripped from the key)', async () => {
      // Arrange — same base, then the changed line differs only in the run of spaces.
      const ctx = await buildSeededContext();
      const base = await commitFile(ctx, 'x\n', []);
      const cA = await commitFile(ctx, 'x y\n', [base]);
      const cB = await commitFile(ctx, 'x  y\n', [base]);

      // Act
      const result = await computePatchId(ctx, cA);
      const other = await computePatchId(ctx, cB);

      // Assert
      expect(result).toBe(other);
    });
  });

  describe('Given two root commits whose added content is identical apart from line boundaries, When patch-ids are computed', () => {
    it('Then the patch-ids are equal (the canonical key concatenates whitespace-stripped lines)', async () => {
      // Arrange — one add carries `b+c` on a single line, the other splits it across
      // two lines; stripping whitespace then concatenating collapses both to one key.
      const ctx = await buildSeededContext();
      const cA = await commitFile(ctx, 'b+c\n', []);
      const cB = await commitFile(ctx, 'b\nc\n', []);

      // Act
      const result = await computePatchId(ctx, cA);
      const other = await computePatchId(ctx, cB);

      // Assert
      expect(result).toBe(other);
    });
  });

  describe('Given ctx.command is wired and a textconv driver is configured, When patch-id is computed', () => {
    it('Then the patch-id uses raw blob bytes — textconv does not affect the equivalence key', async () => {
      // Arrange — ctx with command runner (simulates real Node.js context);
      // a textconv driver is configured; two commits introduce the same change
      // to the same file; patch-ids must match regardless of textconv output.
      let runnerCallCount = 0;
      const ctx = createMemoryContext({
        command: {
          run: async () => {
            runnerCallCount++;
            return { exitCode: 0, stdout: encoder.encode('TRANSFORMED\n') };
          },
        },
      });
      // Write textconv config into the memory context's gitDir
      await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, 'f diff=upper\n');
      await ctx.fs.writeUtf8(
        `${ctx.layout.gitDir}/config`,
        '[diff "upper"]\n\ttextconv = tr a-z A-Z\n',
      );
      const base = await commitFile(ctx, 'before\n', []);
      const cA = await commitFile(ctx, 'after\n', [base]);
      const cB = await commitFile(ctx, 'after\n', [base]);

      // Act
      const patchIdA = await computePatchId(ctx, cA);
      const patchIdB = await computePatchId(ctx, cB);

      // Assert — patch-ids are equal (same logical change) and textconv was NOT invoked
      expect(patchIdA).toBe(patchIdB);
      expect(runnerCallCount).toBe(0);
    });
  });

  describe('Given two commits whose diffs differ only by intra-line whitespace on an over-cap NUL-free single line, When patch-ids are computed', () => {
    it('Then the patch-ids are equal (the line no longer lands in the binaryKey oid list)', async () => {
      // Arrange — a single line over MAX_LINE_BYTES with no NUL. Before this fix, the
      // line-length cap forced isBinary true, so patch-id folded the differing blob oid
      // into binaryKey and the ids would diverge. After the fix the line is text, so
      // intra-line whitespace is stripped from the canonicalised diff, same as the
      // short-line whitespace case above — proving the file no longer takes the binary path.
      const ctx = await buildSeededContext();
      const longPrefix = 'a'.repeat(MAX_LINE_BYTES);
      const base = await commitFile(ctx, 'x\n', []);
      const cA = await commitFile(ctx, `${longPrefix} y\n`, [base]);
      const cB = await commitFile(ctx, `${longPrefix}  y\n`, [base]);

      // Act
      const result = await computePatchId(ctx, cA);
      const other = await computePatchId(ctx, cB);

      // Assert
      expect(result).toBe(other);
    });
  });

  describe('Given the same change padded past the former 50 000-line diffLines cap with identical, unrelated context, When patch-ids are computed', () => {
    it('Then the patch-ids are equal — the padding never enters the diff at all', async () => {
      // Arrange — cA is a small file with the change in immediate context; cB
      // pads well past the former diffLines line cap with lines the change
      // never touches. Before this fix, M+N over that cap forced a whole-file
      // replace, folding every padding line into the id as a spurious
      // delete+insert pair; the true edit distance here is 2 either way, so
      // this file's real hunk is unaffected by the padding's size.
      const ctx = await buildSeededContext();
      const pad = Array.from({ length: 60_000 }, (_, i) => `pad-${i}`).join('\n');
      const baseA = await commitFile(ctx, 'c1\nc2\nc3\ntarget\nd1\nd2\nd3\n', []);
      const cA = await commitFile(ctx, 'c1\nc2\nc3\nCHANGED\nd1\nd2\nd3\n', [baseA]);
      const baseB = await commitFile(ctx, `${pad}\nc1\nc2\nc3\ntarget\nd1\nd2\nd3\n`, []);
      const cB = await commitFile(ctx, `${pad}\nc1\nc2\nc3\nCHANGED\nd1\nd2\nd3\n`, [baseB]);

      // Act
      const result = await computePatchId(ctx, cA);
      const other = await computePatchId(ctx, cB);

      // Assert
      expect(result).toBe(other);
    });
  });

  describe('Given edits that differ by one byte that is not UTF-8', () => {
    describe('When patch-ids are computed', () => {
      it('Then the patch-ids differ', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const sut = idsOfSiblings;

        // Act
        const [result, other] = await sut(
          ctx,
          { content: latin1('\xe9\n') },
          { content: latin1('\xe8\n') },
        );

        // Assert
        expect(result).not.toBe(other);
      });
    });
  });

  describe('Given equal content at two paths that differ by one byte that is not UTF-8', () => {
    describe('When patch-ids are computed', () => {
      it('Then the patch-ids differ', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const sut = idsOfSiblings;

        // Act
        const [result, other] = await sut(
          ctx,
          { content: 'y\n', path: latin1('\xe9') },
          { content: 'y\n', path: latin1('\xe8') },
        );

        // Assert
        expect(result).not.toBe(other);
      });
    });
  });

  describe('Given two commits making the same Latin-1 edit', () => {
    describe('When patch-ids are computed', () => {
      it('Then the patch-ids are equal', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const sut = idsOfSiblings;

        // Act
        const [result, other] = await sut(
          ctx,
          { content: latin1('\xe9\n') },
          { content: latin1('\xe9\n') },
        );

        // Assert
        expect(result).toBe(other);
      });
    });
  });

  describe('Given a character git does not count as whitespace on one side only', () => {
    describe('When patch-ids are computed', () => {
      it.each([
        { label: 'a no-break space', character: '\u00a0' },
        { label: 'a byte order mark', character: '\ufeff' },
        { label: 'a vertical tab', character: '\v' },
        { label: 'a form feed', character: '\f' },
        { label: 'a line separator', character: '\u2028' },
      ])('Then $label makes the patch-ids differ', async ({ character }) => {
        // Arrange
        const ctx = await buildSeededContext();
        const sut = idsOfSiblings;

        // Act
        const [result, other] = await sut(ctx, { content: 'y\n' }, { content: `${character}y\n` });

        // Assert
        expect(result).not.toBe(other);
      });
    });
  });

  describe('Given a character git counts as whitespace on one side only', () => {
    describe('When patch-ids are computed', () => {
      it.each([
        { label: 'a space', character: ' ' },
        { label: 'a TAB', character: '\t' },
        { label: 'a CR', character: '\r' },
      ])('Then $label leaves the patch-ids equal', async ({ character }) => {
        // Arrange
        const ctx = await buildSeededContext();
        const sut = idsOfSiblings;

        // Act
        const [result, other] = await sut(ctx, { content: 'y\n' }, { content: `y${character}\n` });

        // Assert
        expect(result).toBe(other);
      });
    });
  });

  describe('Given the same edit with and without the final newline', () => {
    describe('When patch-ids are computed', () => {
      it('Then the patch-ids are equal (the no-newline marker is not hashed)', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const sut = idsOfSiblings;

        // Act
        const [result, other] = await sut(ctx, { content: 'y\n' }, { content: 'y' });

        // Assert
        expect(result).toBe(other);
      });
    });
  });

  describe('Given the same edit, one of them also setting the executable bit', () => {
    describe('When patch-ids are computed', () => {
      it('Then the patch-ids differ (the mode lines are hashed)', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const sut = idsOfSiblings;

        // Act
        const [result, other] = await sut(
          ctx,
          { content: 'y\n' },
          { content: 'y\n', mode: FILE_MODE.EXECUTABLE },
        );

        // Assert
        expect(result).not.toBe(other);
      });
    });
  });

  describe('Given root commits adding equal content at two paths that are not UTF-8', () => {
    describe('When patch-ids are computed', () => {
      it('Then the patch-ids differ', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const first = await commitEntry(ctx, { content: 'y\n', path: latin1('\xe9') }, []);
        const second = await commitEntry(ctx, { content: 'y\n', path: latin1('\xe8') }, []);
        const sut = computePatchId;

        // Act
        const result = await sut(ctx, first);
        const other = await sut(ctx, second);

        // Assert
        expect(result).not.toBe(other);
      });
    });
  });

  describe('Given commits each removing one of two equal files whose paths are not UTF-8', () => {
    describe('When patch-ids are computed', () => {
      it('Then the patch-ids differ', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const one = { content: 'y\n', path: latin1('\xe9') };
        const two = { content: 'y\n', path: latin1('\xe8') };
        const base = await commitEntries(ctx, [one, two], []);
        const withoutOne = await commitEntries(ctx, [two], [base]);
        const withoutTwo = await commitEntries(ctx, [one], [base]);
        const sut = computePatchId;

        // Act
        const result = await sut(ctx, withoutOne);
        const other = await sut(ctx, withoutTwo);

        // Assert
        expect(result).not.toBe(other);
      });
    });
  });

  describe('Given commits each making one of two equal files whose paths are not UTF-8 executable', () => {
    describe('When patch-ids are computed', () => {
      it('Then the patch-ids differ', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const one = { content: 'y\n', path: latin1('\xe9') };
        const two = { content: 'y\n', path: latin1('\xe8') };
        const base = await commitEntries(ctx, [one, two], []);
        const executable = FILE_MODE.EXECUTABLE;
        const oneSet = await commitEntries(ctx, [{ ...one, mode: executable }, two], [base]);
        const twoSet = await commitEntries(ctx, [one, { ...two, mode: executable }], [base]);
        const sut = computePatchId;

        // Act
        const result = await sut(ctx, oneSet);
        const other = await sut(ctx, twoSet);

        // Assert
        expect(result).not.toBe(other);
      });
    });
  });

  describe('Given commits each editing one of two equal files whose paths are not UTF-8', () => {
    describe('When patch-ids are computed', () => {
      it('Then the patch-ids differ', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const one = { content: 'x\n', path: latin1('\xe9') };
        const two = { content: 'x\n', path: latin1('\xe8') };
        const base = await commitEntries(ctx, [one, two], []);
        const oneEdited = await commitEntries(ctx, [{ ...one, content: 'y\n' }, two], [base]);
        const twoEdited = await commitEntries(ctx, [one, { ...two, content: 'y\n' }], [base]);
        const sut = computePatchId;

        // Act
        const result = await sut(ctx, oneEdited);
        const other = await sut(ctx, twoEdited);

        // Assert
        expect(result).not.toBe(other);
      });
    });
  });

  describe('Given equal files in a directory, at two paths that are not UTF-8', () => {
    const inDirectory = async (ctx: Context, path: string, parents: ReadonlyArray<ObjectId>) => {
      const file = await commitEntry(ctx, { content: 'y\n', path: latin1(path) }, []);
      const { tree } = await readCommitData(ctx, file);
      return commitTree(ctx, [treeEntry(FILE_MODE.DIRECTORY, 'dir', tree)], parents);
    };

    describe('When the patch-ids of the commits adding the directory are computed', () => {
      it('Then the patch-ids differ', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const one = await inDirectory(ctx, '\xe9', []);
        const two = await inDirectory(ctx, '\xe8', []);
        const sut = computePatchId;

        // Act
        const result = await sut(ctx, one);
        const other = await sut(ctx, two);

        // Assert
        expect(result).not.toBe(other);
      });
    });

    describe('When the patch-ids of the commits removing the directory are computed', () => {
      it('Then the patch-ids differ', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const one = await commitTree(ctx, [], [await inDirectory(ctx, '\xe9', [])]);
        const two = await commitTree(ctx, [], [await inDirectory(ctx, '\xe8', [])]);
        const sut = computePatchId;

        // Act
        const result = await sut(ctx, one);
        const other = await sut(ctx, two);

        // Assert
        expect(result).not.toBe(other);
      });
    });
  });

  describe('Given an edit of a path that is not UTF-8 beside a directory whose tree is missing', () => {
    describe('When the patch-id is computed', () => {
      it('Then it equals the id of the edit alone (an unchanged directory is never read)', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const missing = 'e'.repeat(ctx.hashConfig.hexLength) as ObjectId;
        const path = latin1('\xe9');
        const withDirectory = async (content: string, parents: ReadonlyArray<ObjectId>) =>
          commitTree(
            ctx,
            [
              treeEntry(FILE_MODE.DIRECTORY, 'dir', missing),
              treeEntry(FILE_MODE.REGULAR, path, await writeText(ctx, content)),
            ],
            parents,
          );
        const edit = await withDirectory('y\n', [await withDirectory('x\n', [])]);
        const alone = await commitEntry(ctx, { content: 'y\n', path }, [
          await commitEntry(ctx, { content: 'x\n', path }, []),
        ]);
        const sut = computePatchId;

        // Act
        const result = await sut(ctx, edit);

        // Assert
        expect(result).toBe(await sut(ctx, alone));
      });
    });
  });

  describe('Given equal content at two paths that differ by a whitespace character git ignores', () => {
    describe('When patch-ids are computed', () => {
      it.each([
        { label: 'a space', character: ' ' },
        { label: 'a TAB', character: '\t' },
        { label: 'a CR', character: '\r' },
        { label: 'an LF', character: '\n' },
        { label: 'a run of two', character: ' \t' },
      ])('Then $label in the path leaves the patch-ids equal', async ({ character }) => {
        // Arrange
        const ctx = await buildSeededContext();
        const sut = idsOfSiblings;

        // Act
        const [result, other] = await sut(
          ctx,
          { content: 'y\n', path: 'ab' },
          { content: 'y\n', path: `a${character}b` },
        );

        // Assert
        expect(result).toBe(other);
      });
    });
  });

  describe('Given the same edit of a path that is not UTF-8 on bases that differ elsewhere', () => {
    describe('When patch-ids are computed', () => {
      it('Then the patch-ids are equal (only the changed paths are hashed)', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const path = latin1('\xe9');
        const beside = { content: 'z\n', path: 'g' };
        const bare = await commitEntries(ctx, [{ content: 'x\n', path }], []);
        const crowded = await commitEntries(ctx, [{ content: 'x\n', path }, beside], []);
        const onBare = await commitEntries(ctx, [{ content: 'y\n', path }], [bare]);
        const onCrowded = await commitEntries(ctx, [{ content: 'y\n', path }, beside], [crowded]);
        const sut = computePatchId;

        // Act
        const result = await sut(ctx, onBare);
        const other = await sut(ctx, onCrowded);

        // Assert
        expect(result).toBe(other);
      });
    });
  });

  describe('Given two commits editing a path holding a newline differently', () => {
    describe('When patch-ids are computed', () => {
      it('Then the patch-ids differ', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const path = 'a\nb';
        const base = await commitEntry(ctx, { content: 'x\n', path }, []);
        const one = await commitEntry(ctx, { content: 'y\n', path }, [base]);
        const two = await commitEntry(ctx, { content: 'z\n', path }, [base]);
        const sut = computePatchId;

        // Act
        const result = await sut(ctx, one);
        const other = await sut(ctx, two);

        // Assert
        expect(result).not.toBe(other);
      });
    });
  });

  describe('Given the same edit of a path holding a newline on two bases', () => {
    describe('When patch-ids are computed', () => {
      it('Then the patch-ids are equal', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const path = 'a\nb';
        const beside = { content: 'z\n', path: 'g' };
        const bare = await commitEntries(ctx, [{ content: 'x\n', path }], []);
        const crowded = await commitEntries(ctx, [{ content: 'x\n', path }, beside], []);
        const onBare = await commitEntries(ctx, [{ content: 'y\n', path }], [bare]);
        const onCrowded = await commitEntries(ctx, [{ content: 'y\n', path }, beside], [crowded]);
        const sut = computePatchId;

        // Act
        const result = await sut(ctx, onBare);
        const other = await sut(ctx, onCrowded);

        // Assert
        expect(result).toBe(other);
      });
    });
  });

  describe('Given equal content at a path holding a newline and at its quoted spelling', () => {
    describe('When patch-ids are computed', () => {
      it('Then the patch-ids differ', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const sut = computePatchId;
        const one = await commitEntry(ctx, { content: 'y\n', path: 'a\nb' }, []);
        const two = await commitEntry(ctx, { content: 'y\n', path: '"a\\nb"' }, []);

        // Act
        const result = await sut(ctx, one);
        const other = await sut(ctx, two);

        // Assert
        expect(result).not.toBe(other);
      });
    });
  });

  describe('Given equal content at two paths whose second line reads as an index line', () => {
    describe('When patch-ids are computed', () => {
      it('Then the patch-ids differ (a name cannot forge a dropped line)', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const sut = computePatchId;
        const one = await commitEntry(ctx, { content: 'y\n', path: 'a\nindex x' }, []);
        const two = await commitEntry(ctx, { content: 'y\n', path: 'a\nindex y' }, []);

        // Act
        const result = await sut(ctx, one);
        const other = await sut(ctx, two);

        // Assert
        expect(result).not.toBe(other);
      });
    });
  });
});

/** The patch id of `old` becoming `next` in the file `f`. */
const idOfEdit = async (ctx: Context, old: string, next: string): Promise<string> => {
  const base = await commitFile(ctx, old, []);
  return computePatchId(ctx, await commitFile(ctx, next, [base]));
};

describe('computePatchId line matching', () => {
  describe('Given one change and its twin indented differently, which the indent heuristic places apart', () => {
    describe('When patch-ids are computed', () => {
      it('Then the patch-ids match, as git ids are taken without the heuristic', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const sut = idOfEdit;

        // Act
        const result = await sut(ctx, '}\n{\n}\na\n}\nb\na\n', '}\n}\n{\n}\na\n}\nb\na\n');
        const twin = await sut(
          ctx,
          '  }\n    {\n  }\n    a\n  }\n    b\n    a\n',
          '  }\n  }\n    {\n  }\n    a\n  }\n    b\n    a\n',
        );

        // Assert
        expect(result).toBe(twin);
      });
    });
  });

  describe('Given a driver whose algorithm matches the change differently', () => {
    describe('When the patch-id is computed with and without it', () => {
      it('Then the patch-ids match, as git ids take no driver’s algorithm', async () => {
        // Arrange
        const oneCharacterALine = (text: string): string => `${text.split('').join('\n')}\n`;
        const old = oneCharacterALine('b{{bc{d}{a');
        const next = oneCharacterALine('{adc{bb}d{');
        const driven = await contextWith('f diff=d\n', '[diff "d"]\n\talgorithm = histogram\n');
        const plain = await contextWith('');
        const sut = idOfEdit;

        // Act
        const result = await sut(driven, old, next);
        const plainId = await sut(plain, old, next);

        // Assert
        expect(result).toBe(plainId);
      });
    });
  });
});

const LINK_ONE = 'a'.repeat(40) as ObjectId;
const LINK_TWO = 'b'.repeat(40) as ObjectId;
const LINK_THREE = 'c'.repeat(40) as ObjectId;

/** The patch ids of two bumps of the gitlink `sub`, from one base, with the gitlinks at `hidden` ignored. */
const idsOfBumps = async (hidden: string): Promise<readonly [string, string]> => {
  const ctx = await buildSeededContext();
  const shared = {
    drivers: diffDriverReader(ctx),
    hidesGitlink: async (path: string) => path === hidden,
  };
  const base = await commitGitlink(ctx, LINK_ONE, []);
  const one = await commitGitlink(ctx, LINK_TWO, [base]);
  const other = await commitGitlink(ctx, LINK_THREE, [base]);
  return [await computePatchId(ctx, one, shared), await computePatchId(ctx, other, shared)];
};

describe('computePatchId ignored submodules', () => {
  describe('Given two commits bumping a hidden gitlink to different ids', () => {
    describe('When patch-ids are computed', () => {
      it('Then they are equal, as the link is no part of either change', async () => {
        // Arrange
        const sut = idsOfBumps;

        // Act
        const [result, other] = await sut('sub');

        // Assert
        expect(result).toBe(other);
      });
    });
  });

  describe('Given two commits bumping a gitlink that is not hidden to different ids', () => {
    describe('When patch-ids are computed', () => {
      it('Then they differ', async () => {
        // Arrange
        const sut = idsOfBumps;

        // Act
        const [result, other] = await sut('elsewhere');

        // Assert
        expect(result).not.toBe(other);
      });
    });
  });

  describe.each([
    { label: 'edits a file', from: FILE_MODE.REGULAR },
    { label: 'turns a gitlink into a file', from: FILE_MODE.GITLINK },
  ])('Given a commit that $label at a path whose gitlink would be hidden', ({ from }) => {
    describe('When its patch-id is compared with that of an empty commit', () => {
      it('Then they differ, as only a change between gitlinks is left out', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const shared = { drivers: diffDriverReader(ctx), hidesGitlink: async () => true };
        const entry =
          from === FILE_MODE.GITLINK
            ? treeEntry(FILE_MODE.GITLINK, 'f', LINK_ONE)
            : treeEntry(FILE_MODE.REGULAR, 'f', await writeText(ctx, 'x\n'));
        const base = await commitTree(ctx, [entry], []);
        const edit = await commitEntry(ctx, { content: 'y\n' }, [base]);
        const empty = await commitTree(ctx, [entry], [base]);
        const sut = computePatchId;

        // Act
        const result = await sut(ctx, edit, shared);

        // Assert
        expect(result).not.toBe(await sut(ctx, empty, shared));
      });
    });
  });
});

describe('computePatchId added and removed submodules', () => {
  const link = treeEntry(FILE_MODE.GITLINK, 'sub', LINK_ONE);

  describe.each([
    { label: 'adds', before: [], after: [link] },
    { label: 'removes', before: [link], after: [] },
  ])('Given a commit that $label a hidden gitlink', ({ before, after }) => {
    describe('When its patch-id is compared with that of an empty commit', () => {
      it('Then they are equal', async () => {
        // Arrange
        const ctx = await buildSeededContext();
        const shared = { drivers: diffDriverReader(ctx), hidesGitlink: async () => true };
        const base = await commitTree(ctx, before, []);
        const edit = await commitTree(ctx, after, [base]);
        const empty = await commitTree(ctx, before, [base]);
        const sut = computePatchId;

        // Act
        const result = await sut(ctx, edit, shared);

        // Assert
        expect(result).toBe(await sut(ctx, empty, shared));
      });
    });
  });
});
