import { describe, expect, it, vi } from 'vitest';
// `vi` is still used by the bounded-concurrency test below.
import { createMemoryContext } from '../../../../src/adapters/memory/memory-adapter.js';
import { createCommit } from '../../../../src/application/primitives/create-commit.js';
import {
  type MaterialisePatchFilesOptions,
  materialiseOne,
  materialisePatchFiles,
} from '../../../../src/application/primitives/materialise-patch-files.js';
import { writeObject } from '../../../../src/application/primitives/write-object.js';
import { writeTree } from '../../../../src/application/primitives/write-tree.js';
import type {
  AddChange,
  CopyChange,
  DeleteChange,
  DiffChange,
  ModifyChange,
  RenameChange,
  TypeChangeChange,
} from '../../../../src/domain/diff/index.js';
import { isSameKind } from '../../../../src/domain/diff/mode-kind.js';
import { MAX_SCORE } from '../../../../src/domain/diff/similarity.js';
import type { TsgitError } from '../../../../src/domain/error.js';
import type { AuthorIdentity, FilePath, ObjectId } from '../../../../src/domain/objects/index.js';
import { FILE_MODE } from '../../../../src/domain/objects/index.js';
import type { CommandRunner } from '../../../../src/ports/command-runner.js';
import type { Context } from '../../../../src/ports/context.js';

const AUTHOR: AuthorIdentity = {
  name: 'a',
  email: 'a@a',
  timestamp: 0,
  timezoneOffset: '+0000',
};

const utf8 = new TextEncoder();
const utf8Decoder = new TextDecoder();

async function writeBlob(
  ctx: ReturnType<typeof createMemoryContext>,
  content: string,
): Promise<ObjectId> {
  return writeObject(ctx, {
    type: 'blob',
    id: '' as ObjectId,
    content: utf8.encode(content),
  });
}

/**
 * Write a real commit object (type = 'commit') so `readBlob` on its oid
 * throws `unexpectedObjectType('blob', 'commit')`.  This proves the
 * gitlink guard fires BEFORE any attempt to read blob bytes.
 */
async function writeCommitAsGitlink(
  ctx: ReturnType<typeof createMemoryContext>,
  parents: ReadonlyArray<ObjectId> = [],
): Promise<ObjectId> {
  const tree = await writeTree(ctx, []);
  return createCommit(ctx, {
    tree,
    parents: [...parents],
    author: AUTHOR,
    committer: AUTHOR,
    message: 'm',
  });
}

describe('materialisePatchFiles', () => {
  describe('Given more changes than the ioBound limit', () => {
    describe('When materialisePatchFiles is called', () => {
      it('Then in-flight reads peak at exactly the bound', async () => {
        // Arrange — an explicit ioBound distinct from cpuBound so a
        // bucket-swap regression (deriving the pool from the wrong bucket)
        // fails loudly.
        const ioBound = 3;
        const width = ioBound + 4;
        const base = createMemoryContext();
        const changes: AddChange[] = [];
        for (let i = 0; i < width; i++) {
          const oid = await writeBlob(base, `body-${i}\n`);
          changes.push({
            type: 'add',
            newPath: `f${i}.txt` as FilePath,
            newId: oid,
            newMode: FILE_MODE.REGULAR,
          });
        }
        const ctx: ReturnType<typeof createMemoryContext> = {
          ...base,
          concurrency: { cpuBound: 1, ioBound },
        };
        const originalRead = ctx.fs.read.bind(ctx.fs);
        let inFlight = 0;
        let peak = 0;
        vi.spyOn(ctx.fs, 'read').mockImplementation(async (path: string) => {
          inFlight++;
          peak = Math.max(peak, inFlight);
          try {
            return await originalRead(path);
          } finally {
            inFlight--;
          }
        });

        // Act
        const result = await materialisePatchFiles(ctx, changes);

        // Assert — every result hydrated, peak in-flight reaches exactly the bound.
        expect(result).toHaveLength(width);
        expect(peak).toBe(ioBound);
      });
    });
  });

  describe('Given a list of mixed change types', () => {
    describe('When materialisePatchFiles is called', () => {
      it('Then each entry carries the blob bytes appropriate to its kind', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const addOid = await writeBlob(ctx, 'added content\n');
        const delOid = await writeBlob(ctx, 'deleted content\n');
        const renameOid = await writeBlob(ctx, 'renamed content\n');

        const changes: ReadonlyArray<AddChange | DeleteChange | RenameChange> = [
          {
            type: 'add',
            newPath: 'a.txt' as FilePath,
            newId: addOid,
            newMode: FILE_MODE.REGULAR,
          },
          {
            type: 'delete',
            oldPath: 'b.txt' as FilePath,
            oldId: delOid,
            oldMode: FILE_MODE.REGULAR,
          },
          {
            type: 'rename',
            oldPath: 'c.txt' as FilePath,
            newPath: 'd.txt' as FilePath,
            oldId: renameOid,
            newId: renameOid,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.REGULAR,
            similarity: { score: MAX_SCORE, maxScore: MAX_SCORE },
          },
        ];

        // Act
        const result = await materialisePatchFiles(ctx, changes);

        // Assert
        expect(result).toHaveLength(3);
        expect(result[0]?.newContent).toEqual(utf8.encode('added content\n'));
        expect(result[0]?.oldContent).toBeUndefined();
        expect(result[1]?.oldContent).toEqual(utf8.encode('deleted content\n'));
        expect(result[1]?.newContent).toBeUndefined();
        // Pure rename — no content is loaded for either side.
        expect(result[2]?.oldContent).toBeUndefined();
        expect(result[2]?.newContent).toBeUndefined();
      });
    });
  });
});

type Entry = readonly [mode: 'REGULAR' | 'EXECUTABLE' | 'SYMLINK' | 'GITLINK', content: string];

/** What `f`, going from `before` to `after`, materialises to under `.gitattributes` and `config`. */
const materialiseEntry = async (
  setup: {
    readonly attributes: string;
    readonly config: string;
    readonly command?: CommandRunner;
    readonly options?: MaterialisePatchFilesOptions;
  },
  before: Entry | undefined,
  after: Entry | undefined,
) => {
  const { attributes, config, command, options = { applyTextconv: true } } = setup;
  const base = createMemoryContext();
  const ctx = command === undefined ? base : { ...base, command };
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, attributes);
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, config);
  const f = 'f' as FilePath;
  const idOf = async ([, content]: Entry): Promise<ObjectId> => writeBlob(ctx, content);
  const added = after && { newId: await idOf(after), newMode: FILE_MODE[after[0]] };
  const removed = before && { oldId: await idOf(before), oldMode: FILE_MODE[before[0]] };
  const change = (): DiffChange => {
    if (added === undefined) return { type: 'delete', oldPath: f, ...removed! };
    if (removed === undefined) return { type: 'add', newPath: f, ...added };
    const type = isSameKind(added.newMode, removed.oldMode) ? 'modify' : 'type-change';
    return { type, path: f, ...added, ...removed };
  };
  const [file] = await materialisePatchFiles(ctx, [change()], options);
  return file!;
};

const DEFAULT_BINARY = '[diff "default"]\n\tbinary = true\n';
const FILE: Entry = ['REGULAR', 'one\n'];
const EDITED: Entry = ['EXECUTABLE', 'two\n'];

describe('materialisePatchFiles under diff.default.binary', () => {
  const NOT_TWO_FILES: ReadonlyArray<readonly [string, Entry | undefined, Entry | undefined]> = [
    ['an added file', undefined, FILE],
    ['a deleted file', FILE, undefined],
    ['a file turned into a symlink', FILE, ['SYMLINK', 'q']],
    ['a symlink turned into a file', ['SYMLINK', 'q'], FILE],
    ['a retargeted symlink', ['SYMLINK', 'q'], ['SYMLINK', 'r']],
    ['an added gitlink', undefined, ['GITLINK', 'x']],
    ['a deleted gitlink', ['GITLINK', 'x'], undefined],
    ['a moved gitlink', ['GITLINK', 'x'], ['GITLINK', 'y']],
  ];

  describe.each(NOT_TWO_FILES)(
    'Given %s whose own attribute says text',
    (_label, before, after) => {
      describe('When it is materialised with diff.default.binary true', () => {
        it('Then both surfaces are binary', async () => {
          // Arrange
          const sut = materialiseEntry;

          // Act
          const file = await sut({ attributes: 'f diff\n', config: DEFAULT_BINARY }, before, after);

          // Assert
          expect(file.patchBinaryOverride).toBe('binary');
          expect(file.numstatBinaryOverride).toBe('binary');
        });
      });
    },
  );

  describe('Given a caller that reads no attribute', () => {
    describe('When an added file is materialised with diff.default.binary true', () => {
      it('Then no surface is settled', async () => {
        // Arrange
        const sut = materialiseEntry;
        const setup = { attributes: '', config: DEFAULT_BINARY, options: {} };

        // Act
        const file = await sut(setup, undefined, FILE);

        // Assert
        expect(file.patchBinaryOverride).toBeUndefined();
        expect(file.numstatBinaryOverride).toBeUndefined();
      });
    });
  });

  describe('Given an edited regular file whose own attribute says text', () => {
    describe('When it is materialised with diff.default.binary true', () => {
      it('Then both surfaces stay text', async () => {
        // Arrange
        const sut = materialiseEntry;

        // Act
        const file = await sut({ attributes: 'f diff\n', config: DEFAULT_BINARY }, FILE, EDITED);

        // Assert
        expect(file.patchBinaryOverride).toBe('text');
        expect(file.numstatBinaryOverride).toBe('text');
      });
    });
  });

  describe('Given an added file whose own attribute says binary', () => {
    describe('When it is materialised with diff.default.binary false', () => {
      it('Then its own attribute still decides', async () => {
        // Arrange
        const sut = materialiseEntry;
        const config = '[diff "default"]\n\tbinary = false\n';

        // Act
        const file = await sut({ attributes: 'f -diff\n', config }, undefined, FILE);

        // Assert
        expect(file.patchBinaryOverride).toBe('binary');
        expect(file.numstatBinaryOverride).toBe('binary');
      });
    });
  });

  describe('Given an added file whose driver has a textconv', () => {
    describe('When it is materialised with diff.default.binary true', () => {
      it('Then it is binary and the textconv does not run', async () => {
        // Arrange
        const run = vi.fn<CommandRunner['run']>();
        const config = `${DEFAULT_BINARY}[diff "up"]\n\ttextconv = upper\n`;
        const sut = materialiseEntry;

        // Act
        const file = await sut(
          { attributes: 'f diff=up\n', config, command: { run } },
          undefined,
          FILE,
        );

        // Assert
        expect(file.patchBinaryOverride).toBe('binary');
        expect(run).not.toHaveBeenCalled();
      });
    });
  });
});

describe('materialiseOne', () => {
  describe('Given a modify change whose oldId equals newId (mode-only)', () => {
    describe('When materialiseOne is called', () => {
      it('Then both content fields alias the same Uint8Array reference', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const oid = await writeBlob(ctx, 'echo hi\n');
        const change: ModifyChange = {
          type: 'modify',
          path: 'foo.sh' as FilePath,
          oldId: oid,
          newId: oid,
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.EXECUTABLE,
        };

        // Act
        const result = await materialiseOne(ctx, change);

        // Assert — reference identity proves the short-circuit ran without
        // coupling to a specific number of internal readBlob calls. A future
        // refactor that batches reads (e.g. via catFileBatch) keeps the
        // aliasing semantics that consumers actually depend on.
        expect(result.oldContent).toBe(result.newContent);
        expect(result.oldContent).toEqual(utf8.encode('echo hi\n'));
      });
    });
  });

  describe('Given a modify change whose oldId and newId differ', () => {
    describe('When materialiseOne is called', () => {
      it('Then it loads both blobs in parallel', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const oldOid = await writeBlob(ctx, 'old\n');
        const newOid = await writeBlob(ctx, 'new\n');
        const change: ModifyChange = {
          type: 'modify',
          path: 'foo.txt' as FilePath,
          oldId: oldOid,
          newId: newOid,
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.REGULAR,
        };

        // Act
        const result = await materialiseOne(ctx, change);

        // Assert
        expect(result.oldContent).toEqual(utf8.encode('old\n'));
        expect(result.newContent).toEqual(utf8.encode('new\n'));
      });
    });
  });

  describe('Given a type-change change', () => {
    describe('When materialiseOne is called', () => {
      it('Then it loads both sides via the same path as a modify', async () => {
        // Arrange — regular blob to symlink target string.
        const ctx = createMemoryContext();
        const oldOid = await writeBlob(ctx, 'plain text\n');
        const newOid = await writeBlob(ctx, '/target/path');
        const change: TypeChangeChange = {
          type: 'type-change',
          path: 'foo' as FilePath,
          oldId: oldOid,
          newId: newOid,
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.SYMLINK,
        };

        // Act
        const result = await materialiseOne(ctx, change);

        // Assert
        expect(result.oldContent).toEqual(utf8.encode('plain text\n'));
        expect(result.newContent).toEqual(utf8.encode('/target/path'));
      });
    });
  });

  describe('Given a sub-100% rename change (score < MAX_SCORE)', () => {
    describe('When materialiseOne is called', () => {
      it('Then it loads both oldId and newId blobs in parallel', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const oldOid = await writeBlob(ctx, 'original content\n');
        const newOid = await writeBlob(ctx, 'modified content\n');
        const change: RenameChange = {
          type: 'rename',
          oldPath: 'src.txt' as FilePath,
          newPath: 'dst.txt' as FilePath,
          oldId: oldOid,
          newId: newOid,
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.REGULAR,
          similarity: { score: MAX_SCORE - 1, maxScore: MAX_SCORE },
        };

        // Act
        const result = await materialiseOne(ctx, change);

        // Assert — both sides loaded
        expect(result.oldContent).toEqual(utf8.encode('original content\n'));
        expect(result.newContent).toEqual(utf8.encode('modified content\n'));
      });
    });
  });

  describe('Given an R100 rename change (score === MAX_SCORE)', () => {
    describe('When materialiseOne is called', () => {
      it('Then it loads neither side (oldContent and newContent are undefined)', async () => {
        // Arrange — pure rename: score === MAX_SCORE means no content needed
        const ctx = createMemoryContext();
        const oid = await writeBlob(ctx, 'same content\n');
        const change: RenameChange = {
          type: 'rename',
          oldPath: 'src.txt' as FilePath,
          newPath: 'dst.txt' as FilePath,
          oldId: oid,
          newId: oid,
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.REGULAR,
          similarity: { score: MAX_SCORE, maxScore: MAX_SCORE },
        };

        // Act
        const result = await materialiseOne(ctx, change);

        // Assert — no blob content loaded for a pure rename
        expect(result.oldContent).toBeUndefined();
        expect(result.newContent).toBeUndefined();
      });
    });
  });

  describe('Given a sub-100% copy change (score < MAX_SCORE)', () => {
    describe('When materialiseOne is called', () => {
      it('Then it loads both oldId (source preimage) and newId (destination) blobs in parallel', async () => {
        // Arrange — copy at < MAX_SCORE: source preimage + destination both needed for hunk
        const ctx = createMemoryContext();
        const oldOid = await writeBlob(ctx, 'source content\n');
        const newOid = await writeBlob(ctx, 'copied content\n');
        const change: CopyChange = {
          type: 'copy',
          oldPath: 'src.txt' as FilePath,
          newPath: 'dst.txt' as FilePath,
          oldId: oldOid,
          newId: newOid,
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.REGULAR,
          similarity: { score: MAX_SCORE - 1, maxScore: MAX_SCORE },
        };

        // Act
        const result = await materialiseOne(ctx, change);

        // Assert — both sides loaded
        expect(result.oldContent).toEqual(utf8.encode('source content\n'));
        expect(result.newContent).toEqual(utf8.encode('copied content\n'));
      });
    });
  });

  describe('Given an exact copy change (score === MAX_SCORE)', () => {
    describe('When materialiseOne is called', () => {
      it('Then it loads neither side (oldContent and newContent are undefined)', async () => {
        // Arrange — C100: content byte-identical, no content needed for the header-only patch
        const ctx = createMemoryContext();
        const oid = await writeBlob(ctx, 'same content\n');
        const change: CopyChange = {
          type: 'copy',
          oldPath: 'src.txt' as FilePath,
          newPath: 'dst.txt' as FilePath,
          oldId: oid,
          newId: oid,
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.REGULAR,
          similarity: { score: MAX_SCORE, maxScore: MAX_SCORE },
        };

        // Act
        const result = await materialiseOne(ctx, change);

        // Assert — no blob content loaded for an exact copy
        expect(result.oldContent).toBeUndefined();
        expect(result.newContent).toBeUndefined();
      });
    });
  });

  describe('Given an add change with a gitlink new side', () => {
    describe('When materialiseOne is called', () => {
      it('Then newContent is the synthesized Subproject commit line without reading a blob', async () => {
        // Arrange — gitlink oid is a real commit so readBlob would throw if called
        const ctx = createMemoryContext();
        const gitlinkOid = await writeCommitAsGitlink(ctx);
        const change: AddChange = {
          type: 'add',
          newPath: 'sub' as FilePath,
          newId: gitlinkOid,
          newMode: FILE_MODE.GITLINK,
        };

        // Act
        const result = await materialiseOne(ctx, change);

        // Assert
        expect(result.newContent).toEqual(utf8.encode(`Subproject commit ${gitlinkOid}\n`));
        expect(result.oldContent).toBeUndefined();
      });
    });
  });

  describe('Given a delete change with a gitlink old side', () => {
    describe('When materialiseOne is called', () => {
      it('Then oldContent is the synthesized Subproject commit line without reading a blob', async () => {
        // Arrange — gitlink oid is a real commit so readBlob would throw if called
        const ctx = createMemoryContext();
        const gitlinkOid = await writeCommitAsGitlink(ctx);
        const change: DeleteChange = {
          type: 'delete',
          oldPath: 'sub' as FilePath,
          oldId: gitlinkOid,
          oldMode: FILE_MODE.GITLINK,
        };

        // Act
        const result = await materialiseOne(ctx, change);

        // Assert
        expect(result.oldContent).toEqual(utf8.encode(`Subproject commit ${gitlinkOid}\n`));
        expect(result.newContent).toBeUndefined();
      });
    });
  });

  describe('Given a gitlink-to-gitlink modify (pointer bump, both sides gitlink, different oids)', () => {
    describe('When materialiseOne is called', () => {
      it('Then both oldContent and newContent are synthesized Subproject commit lines without reading a blob', async () => {
        // Arrange — both oids are real commits so readBlob would throw on either
        const ctx = createMemoryContext();
        const oldGitlinkOid = await writeCommitAsGitlink(ctx);
        const newGitlinkOid = await writeCommitAsGitlink(ctx, [oldGitlinkOid]);
        const change: ModifyChange = {
          type: 'modify',
          path: 'sub' as FilePath,
          oldId: oldGitlinkOid,
          newId: newGitlinkOid,
          oldMode: FILE_MODE.GITLINK,
          newMode: FILE_MODE.GITLINK,
        };

        // Act
        const result = await materialiseOne(ctx, change);

        // Assert — oids differ so same-id short-circuit is not taken
        expect(result.oldContent).toEqual(utf8.encode(`Subproject commit ${oldGitlinkOid}\n`));
        expect(result.newContent).toEqual(utf8.encode(`Subproject commit ${newGitlinkOid}\n`));
      });
    });
  });

  describe('Given a type-change with gitlink on the new side (regular-to-gitlink)', () => {
    describe('When materialiseOne is called', () => {
      it('Then newContent is synthesized and oldContent is the real blob bytes', async () => {
        // Arrange — newId is a real commit; readBlob on it would throw
        const ctx = createMemoryContext();
        const oldOid = await writeBlob(ctx, 'regular content\n');
        const gitlinkOid = await writeCommitAsGitlink(ctx);
        const change: TypeChangeChange = {
          type: 'type-change',
          path: 'fg' as FilePath,
          oldId: oldOid,
          newId: gitlinkOid,
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.GITLINK,
        };

        // Act
        const result = await materialiseOne(ctx, change);

        // Assert
        expect(result.newContent).toEqual(utf8.encode(`Subproject commit ${gitlinkOid}\n`));
        expect(result.oldContent).toEqual(utf8.encode('regular content\n'));
      });
    });
  });

  describe('Given a type-change with gitlink on the old side (gitlink-to-regular)', () => {
    describe('When materialiseOne is called', () => {
      it('Then oldContent is synthesized and newContent is the real blob bytes', async () => {
        // Arrange — oldId is a real commit; readBlob on it would throw
        const ctx = createMemoryContext();
        const gitlinkOid = await writeCommitAsGitlink(ctx);
        const newOid = await writeBlob(ctx, 'regular content\n');
        const change: TypeChangeChange = {
          type: 'type-change',
          path: 'gf' as FilePath,
          oldId: gitlinkOid,
          newId: newOid,
          oldMode: FILE_MODE.GITLINK,
          newMode: FILE_MODE.REGULAR,
        };

        // Act
        const result = await materialiseOne(ctx, change);

        // Assert
        expect(result.oldContent).toEqual(utf8.encode(`Subproject commit ${gitlinkOid}\n`));
        expect(result.newContent).toEqual(utf8.encode('regular content\n'));
      });
    });
  });

  // --- Textconv transform cases ---

  describe('Given a mode-only modify (oldId === newId) with textconv configured and applyTextconv opt-in', () => {
    describe('When materialisePatchFiles is called with applyTextconv: true', () => {
      it('Then both sides carry the RAW blob on the numstat surface, never the textconv output', async () => {
        // Arrange — the shared-oid short-circuit reads the blob once; the
        // numstat surface must still see the RAW bytes on both sides.
        const transformed = utf8.encode('HELLO WORLD\n');
        const runner: CommandRunner = { run: async () => ({ exitCode: 0, stdout: transformed }) };
        const ctx = createMemoryContext({ command: runner });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, 'a.x diff=upper\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[diff "upper"]\n\ttextconv = tr a-z A-Z\n',
        );
        const oid = await writeBlob(ctx, 'hello world\n');
        const change: ModifyChange = {
          type: 'modify',
          path: 'a.x' as FilePath,
          oldId: oid,
          newId: oid,
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.EXECUTABLE,
        };

        // Act
        const result = await materialisePatchFiles(ctx, [change], { applyTextconv: true });

        // Assert — patch content is transformed; numstat content stays raw
        expect(result).toHaveLength(1);
        expect(result[0]?.oldContent).toEqual(transformed);
        expect(result[0]?.newContent).toEqual(transformed);
        expect(result[0]?.numstatOldContent).toEqual(utf8.encode('hello world\n'));
        expect(result[0]?.numstatNewContent).toEqual(utf8.encode('hello world\n'));
      });
    });
  });

  describe('Given a modify change with textconv configured and applyTextconv opt-in (display path)', () => {
    describe('When materialisePatchFiles is called with applyTextconv: true', () => {
      it('Then both sides are transformed by the textconv command output', async () => {
        // Arrange
        const oldTransformed = utf8.encode('HELLO WORLD\n');
        const newTransformed = utf8.encode('HELLO THERE\n');
        const runner: CommandRunner = {
          run: async (req) => {
            const staged = utf8Decoder.decode(await ctx.fs.read(req.args?.at(-1) ?? ''));
            if (staged === 'hello world\n') return { exitCode: 0, stdout: oldTransformed };
            return { exitCode: 0, stdout: newTransformed };
          },
        };
        const ctx: Context = createMemoryContext({ command: runner });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, 'a.x diff=upper\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[diff "upper"]\n\ttextconv = tr a-z A-Z\n',
        );
        const oldOid = await writeBlob(ctx, 'hello world\n');
        const newOid = await writeBlob(ctx, 'hello there\n');
        const change: ModifyChange = {
          type: 'modify',
          path: 'a.x' as FilePath,
          oldId: oldOid,
          newId: newOid,
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.REGULAR,
        };

        // Act
        const result = await materialisePatchFiles(ctx, [change], { applyTextconv: true });

        // Assert — both sides are textconv-transformed
        expect(result).toHaveLength(1);
        expect(result[0]?.oldContent).toEqual(oldTransformed);
        expect(result[0]?.newContent).toEqual(newTransformed);
        // Assert — the numstat surface carries the RAW (pre-textconv) bytes,
        // never the transformed patch content (git's builtin_diffstat never
        // applies textconv).
        expect(result[0]?.numstatOldContent).toEqual(utf8.encode('hello world\n'));
        expect(result[0]?.numstatNewContent).toEqual(utf8.encode('hello there\n'));
        // OIDs on the change are untouched
        expect(result[0]?.change.type).toBe('modify');
        if (result[0]?.change.type === 'modify') {
          expect(result[0].change.oldId).toBe(oldOid);
          expect(result[0].change.newId).toBe(newOid);
        }
      });
    });
  });

  describe('Given an add change with textconv configured and applyTextconv opt-in', () => {
    describe('When materialisePatchFiles is called with applyTextconv: true', () => {
      it('Then only the new side is transformed (T-ADD)', async () => {
        // Arrange
        const newTransformed = utf8.encode('HELLO WORLD\n');
        const runner: CommandRunner = {
          run: async () => ({ exitCode: 0, stdout: newTransformed }),
        };
        const ctx = createMemoryContext({ command: runner });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, 'a.x diff=upper\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[diff "upper"]\n\ttextconv = tr a-z A-Z\n',
        );
        const newOid = await writeBlob(ctx, 'hello world\n');
        const change: AddChange = {
          type: 'add',
          newPath: 'a.x' as FilePath,
          newId: newOid,
          newMode: FILE_MODE.REGULAR,
        };

        // Act
        const result = await materialisePatchFiles(ctx, [change], { applyTextconv: true });

        // Assert — new side is transformed, old side absent
        expect(result).toHaveLength(1);
        expect(result[0]?.newContent).toEqual(newTransformed);
        expect(result[0]?.oldContent).toBeUndefined();
        // Assert — numstat carries the RAW new side, never the converted bytes
        expect(result[0]?.numstatNewContent).toEqual(utf8.encode('hello world\n'));
      });
    });
  });

  describe('Given a delete change with textconv configured and applyTextconv opt-in', () => {
    describe('When materialisePatchFiles is called with applyTextconv: true', () => {
      it('Then only the old side is transformed', async () => {
        // Arrange
        const oldTransformed = utf8.encode('HELLO WORLD\n');
        const runner: CommandRunner = {
          run: async () => ({ exitCode: 0, stdout: oldTransformed }),
        };
        const ctx = createMemoryContext({ command: runner });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, 'a.x diff=upper\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[diff "upper"]\n\ttextconv = tr a-z A-Z\n',
        );
        const oldOid = await writeBlob(ctx, 'hello world\n');
        const change: DeleteChange = {
          type: 'delete',
          oldPath: 'a.x' as FilePath,
          oldId: oldOid,
          oldMode: FILE_MODE.REGULAR,
        };

        // Act
        const result = await materialisePatchFiles(ctx, [change], { applyTextconv: true });

        // Assert — old side is transformed, new side absent
        expect(result).toHaveLength(1);
        expect(result[0]?.oldContent).toEqual(oldTransformed);
        expect(result[0]?.newContent).toBeUndefined();
        // Assert — numstat carries the RAW old side, never the converted bytes
        expect(result[0]?.numstatOldContent).toEqual(utf8.encode('hello world\n'));
      });
    });
  });

  describe('Given an add change with gitlink mode and textconv opt-in', () => {
    describe('When materialisePatchFiles is called with applyTextconv: true', () => {
      it('Then gitlink side is NOT transformed (synthesized Subproject commit line)', async () => {
        // Arrange
        let runnerCalled = false;
        const runner: CommandRunner = {
          run: async () => {
            runnerCalled = true;
            return { exitCode: 0, stdout: utf8.encode('SHOULD NOT HAPPEN\n') };
          },
        };
        const ctx = createMemoryContext({ command: runner });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, 'sub diff=upper\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[diff "upper"]\n\ttextconv = tr a-z A-Z\n',
        );
        const gitlinkOid = await writeCommitAsGitlink(ctx);
        const change: AddChange = {
          type: 'add',
          newPath: 'sub' as FilePath,
          newId: gitlinkOid,
          newMode: FILE_MODE.GITLINK,
        };

        // Act
        const result = await materialisePatchFiles(ctx, [change], { applyTextconv: true });

        // Assert — gitlink side is synthesized, NOT transformed
        expect(result).toHaveLength(1);
        expect(result[0]?.newContent).toEqual(utf8.encode(`Subproject commit ${gitlinkOid}\n`));
        expect(runnerCalled).toBe(false);
        // Assert — the gitlink early-return never reaches the numstat-content
        // plumbing (there is no separate raw form to carry for a gitlink side)
        expect(result[0]?.numstatNewContent).toBeUndefined();
      });
    });
  });

  describe('Given a modify change with ctx.command present but no applyTextconv opt-in', () => {
    describe('When materialiseOne is called without getProvider', () => {
      it('Then content is byte-identical raw blob bytes (textconv does not leak)', async () => {
        // Arrange — ctx.command is wired (simulates patch-id / rebase context)
        const runner: CommandRunner = {
          run: async () => ({ exitCode: 0, stdout: utf8.encode('SHOULD NOT HAPPEN\n') }),
        };
        const ctx = createMemoryContext({ command: runner });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, 'a.x diff=upper\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[diff "upper"]\n\ttextconv = tr a-z A-Z\n',
        );
        const oldOid = await writeBlob(ctx, 'hello world\n');
        const newOid = await writeBlob(ctx, 'hello there\n');
        const change: ModifyChange = {
          type: 'modify',
          path: 'a.x' as FilePath,
          oldId: oldOid,
          newId: newOid,
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.REGULAR,
        };

        // Act — no applyTextconv option: raw path
        const result = await materialiseOne(ctx, change);

        // Assert — raw bytes returned unchanged even though ctx.command is present
        expect(result.oldContent).toEqual(utf8.encode('hello world\n'));
        expect(result.newContent).toEqual(utf8.encode('hello there\n'));
      });
    });

    describe('When materialisePatchFiles is called without applyTextconv option', () => {
      it('Then content is byte-identical raw blob bytes (textconv does not leak)', async () => {
        // Arrange — ctx.command is wired (simulates patch-id / rebase / range-diff context)
        const runner: CommandRunner = {
          run: async () => ({ exitCode: 0, stdout: utf8.encode('SHOULD NOT HAPPEN\n') }),
        };
        const ctx = createMemoryContext({ command: runner });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, 'a.x diff=upper\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[diff "upper"]\n\ttextconv = tr a-z A-Z\n',
        );
        const oldOid = await writeBlob(ctx, 'hello world\n');
        const newOid = await writeBlob(ctx, 'hello there\n');
        const change: ModifyChange = {
          type: 'modify',
          path: 'a.x' as FilePath,
          oldId: oldOid,
          newId: newOid,
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.REGULAR,
        };

        // Act — default path (no applyTextconv): raw bytes
        const result = await materialisePatchFiles(ctx, [change]);

        // Assert — raw bytes returned unchanged even though ctx.command is present
        expect(result).toHaveLength(1);
        expect(result[0]?.oldContent).toEqual(utf8.encode('hello world\n'));
        expect(result[0]?.newContent).toEqual(utf8.encode('hello there\n'));
      });
    });
  });

  describe('Given a modify change with no ctx.command (default diff path)', () => {
    describe('When materialiseOne is called', () => {
      it('Then content is byte-identical raw blob bytes (default path unchanged)', async () => {
        // Arrange
        const ctx = createMemoryContext(); // no command runner
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, 'a.x diff=upper\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[diff "upper"]\n\ttextconv = tr a-z A-Z\n',
        );
        const oldOid = await writeBlob(ctx, 'hello world\n');
        const newOid = await writeBlob(ctx, 'hello there\n');
        const change: ModifyChange = {
          type: 'modify',
          path: 'a.x' as FilePath,
          oldId: oldOid,
          newId: newOid,
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.REGULAR,
        };

        // Act
        const result = await materialiseOne(ctx, change);

        // Assert — raw bytes returned unchanged (no textconv)
        expect(result.oldContent).toEqual(utf8.encode('hello world\n'));
        expect(result.newContent).toEqual(utf8.encode('hello there\n'));
      });
    });
  });

  describe('Given two add changes with textconv configured and applyTextconv opt-in (concurrent)', () => {
    describe('When materialisePatchFiles is called with both changes', () => {
      it('Then each file gets its own correct textconv output with no temp-file collision', async () => {
        // Arrange — two different files with different textconv outputs;
        // concurrent execution must not clobber each other's temp files.
        const fileATransformed = utf8.encode('CONTENT A\n');
        const fileBTransformed = utf8.encode('CONTENT B\n');
        const calls: string[] = [];
        const runner: CommandRunner = {
          run: async (req) => {
            const staged = req.args?.at(-1) ?? '';
            calls.push(staged);
            if (staged.endsWith('/a.txt')) return { exitCode: 0, stdout: fileATransformed };
            if (staged.endsWith('/b.txt')) return { exitCode: 0, stdout: fileBTransformed };
            return { exitCode: 0, stdout: utf8.encode('UNEXPECTED\n') };
          },
        };
        const ctx = createMemoryContext({ command: runner });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, '*.txt diff=upper\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[diff "upper"]\n\ttextconv = tr a-z A-Z\n',
        );
        const oidA = await writeBlob(ctx, 'content a\n');
        const oidB = await writeBlob(ctx, 'content b\n');
        const changeA: AddChange = {
          type: 'add',
          newPath: 'a.txt' as FilePath,
          newId: oidA,
          newMode: FILE_MODE.REGULAR,
        };
        const changeB: AddChange = {
          type: 'add',
          newPath: 'b.txt' as FilePath,
          newId: oidB,
          newMode: FILE_MODE.REGULAR,
        };

        // Act — two changes run concurrently via boundedMap
        const result = await materialisePatchFiles(ctx, [changeA, changeB], {
          applyTextconv: true,
        });

        // Assert — each file received its own correctly-transformed content
        expect(result).toHaveLength(2);
        expect(result[0]?.newContent).toEqual(fileATransformed);
        expect(result[1]?.newContent).toEqual(fileBTransformed);
        // Both calls happened (temp paths were distinct, no clobber)
        expect(calls).toHaveLength(2);
        expect(calls[0]).not.toBe(calls[1]);
      });
    });
  });

  // --- Binary override via diff attribute ---

  describe('Given a modify change with -diff attribute and applyTextconv opt-in (no runner — off-node path)', () => {
    describe('When materialisePatchFiles is called with applyTextconv: true on a memory context (no command)', () => {
      it('Then PatchFile has patchBinaryOverride binary and numstatBinaryOverride binary', async () => {
        // Arrange — memory context has no runner; -diff forces binary override in-process
        const ctx = createMemoryContext(); // no command runner
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, '*.bin -diff\n');
        const oldOid = await writeBlob(ctx, 'textual old content\n');
        const newOid = await writeBlob(ctx, 'textual new content\n');
        const change: ModifyChange = {
          type: 'modify',
          path: 'file.bin' as FilePath,
          oldId: oldOid,
          newId: newOid,
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.REGULAR,
        };

        // Act
        const result = await materialisePatchFiles(ctx, [change], { applyTextconv: true });

        // Assert — -diff attribute forces binary both surfaces, even without a runner
        expect(result).toHaveLength(1);
        expect(result[0]?.patchBinaryOverride).toBe('binary');
        expect(result[0]?.numstatBinaryOverride).toBe('binary');
      });
    });
  });

  describe('Given a modify change with bare diff attribute (force text) and NUL content, applyTextconv opt-in', () => {
    describe('When materialisePatchFiles is called with applyTextconv: true on a memory context', () => {
      it('Then PatchFile has patchBinaryOverride text and numstatBinaryOverride text', async () => {
        // Arrange — bare diff forces text even over NUL content
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, 'f diff\n');
        const NUL_CONTENT = new Uint8Array([0x68, 0x69, 0x00, 0x0a]); // "hi\0\n"
        const oldOid = await writeObject(ctx, {
          type: 'blob',
          id: '' as ObjectId,
          content: NUL_CONTENT,
        });
        const NUL_CONTENT2 = new Uint8Array([0x68, 0x6f, 0x00, 0x0a]); // "ho\0\n"
        const newOid = await writeObject(ctx, {
          type: 'blob',
          id: '' as ObjectId,
          content: NUL_CONTENT2,
        });
        const change: ModifyChange = {
          type: 'modify',
          path: 'f' as FilePath,
          oldId: oldOid,
          newId: newOid,
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.REGULAR,
        };

        // Act
        const result = await materialisePatchFiles(ctx, [change], { applyTextconv: true });

        // Assert — bare diff forces text both surfaces
        expect(result).toHaveLength(1);
        expect(result[0]?.patchBinaryOverride).toBe('text');
        expect(result[0]?.numstatBinaryOverride).toBe('text');
      });
    });
  });

  describe('Given a modify change with diff=up textconv configured and NUL-bearing raw blob but NUL-stripping textconv output', () => {
    describe('When materialisePatchFiles is called with applyTextconv: true', () => {
      it('Then patchBinaryOverride is text AND numstatBinaryOverride is binary (raw blob NUL computed before transform)', async () => {
        // Arrange — NUL-stripping textconv: raw=NUL ⇒ numstat:binary; output=clean ⇒ patch:text
        const NUL_CONTENT = new Uint8Array([0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x00, 0x0a]); // "hello\0\n"
        const cleanOutput = utf8.encode('HELLO\n');
        const runner: CommandRunner = {
          run: async () => ({ exitCode: 0, stdout: cleanOutput }),
        };
        const ctx = createMemoryContext({ command: runner });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, 'f diff=up\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[diff "up"]\n\ttextconv = strip-nul-and-upper\n',
        );
        const oldOid = await writeObject(ctx, {
          type: 'blob',
          id: '' as ObjectId,
          content: NUL_CONTENT,
        });
        const NUL_CONTENT2 = new Uint8Array([0x77, 0x6f, 0x72, 0x6c, 0x64, 0x00, 0x0a]); // "world\0\n"
        const newOid = await writeObject(ctx, {
          type: 'blob',
          id: '' as ObjectId,
          content: NUL_CONTENT2,
        });
        const change: ModifyChange = {
          type: 'modify',
          path: 'f' as FilePath,
          oldId: oldOid,
          newId: newOid,
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.REGULAR,
        };

        // Act
        const result = await materialisePatchFiles(ctx, [change], { applyTextconv: true });

        // Assert — patch=text (textconv output drives display), numstat=binary (raw blob has NUL)
        expect(result).toHaveLength(1);
        expect(result[0]?.patchBinaryOverride).toBe('text');
        expect(result[0]?.numstatBinaryOverride).toBe('binary');
        // Content is the transformed output (textconv ran)
        expect(result[0]?.oldContent).toEqual(cleanOutput);
        expect(result[0]?.newContent).toEqual(cleanOutput);
      });
    });
  });

  describe('Given a modify change with no applyTextconv opt-in (content-stable path)', () => {
    describe('When materialisePatchFiles is called without opt-in', () => {
      it('Then every PatchFile has patchBinaryOverride undefined and numstatBinaryOverride undefined', async () => {
        // Arrange — -diff attribute would force binary, but no opt-in ⇒ no override
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, 'f -diff\n');
        const oldOid = await writeBlob(ctx, 'hello\n');
        const newOid = await writeBlob(ctx, 'world\n');
        const change: ModifyChange = {
          type: 'modify',
          path: 'f' as FilePath,
          oldId: oldOid,
          newId: newOid,
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.REGULAR,
        };

        // Act — no applyTextconv: content-stable callers
        const result = await materialisePatchFiles(ctx, [change]);

        // Assert — both overrides absent; content-stable boundary preserved
        expect(result).toHaveLength(1);
        expect(result[0]?.patchBinaryOverride).toBeUndefined();
        expect(result[0]?.numstatBinaryOverride).toBeUndefined();
      });
    });
  });

  describe('Given a modify change with -diff attribute and applyTextconv opt-in', () => {
    describe('When materialisePatchFiles is called', () => {
      it('Then patchBinaryOverride and numstatBinaryOverride are set from the single attribute lookup', async () => {
        // Arrange — verifies override is set (proving the provider was used correctly)
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, 'x.f -diff\n');
        const oldOid = await writeBlob(ctx, 'old\n');
        const newOid = await writeBlob(ctx, 'new\n');
        const change: ModifyChange = {
          type: 'modify',
          path: 'x.f' as FilePath,
          oldId: oldOid,
          newId: newOid,
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.REGULAR,
        };

        // Act
        const result = await materialisePatchFiles(ctx, [change], { applyTextconv: true });

        // Assert — override was set (proving provider lookup ran)
        expect(result).toHaveLength(1);
        expect(result[0]?.patchBinaryOverride).toBe('binary');
        expect(result[0]?.numstatBinaryOverride).toBe('binary');
        // Content is the raw blob (no textconv runner)
        expect(result[0]?.oldContent).toEqual(utf8.encode('old\n'));
        expect(result[0]?.newContent).toEqual(utf8.encode('new\n'));
      });
    });
  });

  // --- Mutation-kill: resolveTextconvCommand empty-string and absent-key edge cases (L73 / L104) ---

  describe('Given a modify change with diff=empty and textconv set to empty string in git config', () => {
    describe('When materialisePatchFiles is called with applyTextconv: true', () => {
      it('Then the empty command is configured and the diff dies with TEXTCONV_FAILED without running it', async () => {
        // Arrange — git keeps an empty textconv value and fails to start it ("cannot run :")
        let runnerCalled = false;
        const runner: CommandRunner = {
          run: async () => {
            runnerCalled = true;
            return { exitCode: 0, stdout: utf8.encode('SHOULD NOT HAPPEN\n') };
          },
        };
        const ctx = createMemoryContext({ command: runner });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, 'f.nc diff=empty\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[diff "empty"]\n\ttextconv = \n', // empty value
        );
        const oldOid = await writeBlob(ctx, 'old content\n');
        const newOid = await writeBlob(ctx, 'new content\n');
        const change: ModifyChange = {
          type: 'modify',
          path: 'f.nc' as FilePath,
          oldId: oldOid,
          newId: newOid,
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.REGULAR,
        };

        // Act
        let caught: unknown;
        try {
          await materialisePatchFiles(ctx, [change], { applyTextconv: true });
        } catch (error) {
          caught = error;
        }

        // Assert
        expect((caught as TsgitError).data).toEqual({ code: 'TEXTCONV_FAILED', command: '' });
        expect(runnerCalled).toBe(false);
      });
    });
  });

  describe('Given a configured textconv driver and runTextconv: false', () => {
    describe('When materialisePatchFiles is called with applyTextconv: true', () => {
      it('Then the raw bytes come back with the driver override resolved and the driver never runs', async () => {
        // Arrange
        let runnerCalled = false;
        const runner: CommandRunner = {
          run: async () => {
            runnerCalled = true;
            return { exitCode: 0, stdout: utf8.encode('CONVERTED\n') };
          },
        };
        const ctx = createMemoryContext({ command: runner });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, 'f.t diff=t\n');
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, '[diff "t"]\n\ttextconv = cat\n');
        const change: ModifyChange = {
          type: 'modify',
          path: 'f.t' as FilePath,
          oldId: await writeBlob(ctx, 'old\n'),
          newId: await writeBlob(ctx, 'new\n'),
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.REGULAR,
        };

        // Act
        const result = await materialisePatchFiles(ctx, [change], {
          applyTextconv: true,
          runTextconv: false,
        });

        // Assert
        expect(result[0]?.oldContent).toEqual(utf8.encode('old\n'));
        expect(result[0]?.newContent).toEqual(utf8.encode('new\n'));
        expect(result[0]?.numstatBinaryOverride).toBe('text');
        expect(runnerCalled).toBe(false);
      });
    });
  });

  describe('Given a modify change with diff=plain where the driver section has no textconv key (N4 shape)', () => {
    describe('When materialisePatchFiles is called with applyTextconv: true', () => {
      it('Then no binary override is set (command undefined → textconvConfigured false → EMPTY pair)', async () => {
        // Arrange — named driver exists but has no textconv key: textconvConfigured must stay false
        const ctx = createMemoryContext(); // no runner — off-node path
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, 'a.pl diff=plain\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[diff "plain"]\n\tword-diff = color\n', // section present, no textconv
        );
        const oldOid = await writeBlob(ctx, 'old\n');
        const newOid = await writeBlob(ctx, 'new\n');
        const change: ModifyChange = {
          type: 'modify',
          path: 'a.pl' as FilePath,
          oldId: oldOid,
          newId: newOid,
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.REGULAR,
        };

        // Act
        const result = await materialisePatchFiles(ctx, [change], { applyTextconv: true });

        // Assert — no textconv key → resolveTextconvCommand returns undefined →
        //           textconvConfigured = false → resolveBinaryOverride returns EMPTY
        expect(result).toHaveLength(1);
        expect(result[0]?.patchBinaryOverride).toBeUndefined();
        expect(result[0]?.numstatBinaryOverride).toBeUndefined();
      });
    });
  });

  // --- Mutation-kill: withOverride key-absence when pair.numstat is undefined (L140) ---

  describe('Given a modify change with unspecified diff attribute and applyTextconv opt-in', () => {
    describe('When materialisePatchFiles is called with applyTextconv: true', () => {
      it('Then numstatBinaryOverride key is absent from the PatchFile (not present-but-undefined)', async () => {
        // Arrange — unspecified diff attr → resolveBinaryOverride returns EMPTY (no patch/numstat)
        const ctx = createMemoryContext();
        // no .gitattributes: diff attribute resolves to 'unspecified'
        const oldOid = await writeBlob(ctx, 'old\n');
        const newOid = await writeBlob(ctx, 'new\n');
        const change: ModifyChange = {
          type: 'modify',
          path: 'plain.txt' as FilePath,
          oldId: oldOid,
          newId: newOid,
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.REGULAR,
        };

        // Act
        const result = await materialisePatchFiles(ctx, [change], { applyTextconv: true });

        // Assert — key must be ABSENT, not merely undefined (pins the no-override default)
        expect(result).toHaveLength(1);
        expect('numstatBinaryOverride' in (result[0] ?? {})).toBe(false);
        expect('patchBinaryOverride' in (result[0] ?? {})).toBe(false);
      });
    });
  });

  // --- Mutation-kill: maybeTextconv gitlink guard (L130) ---

  describe('Given a type-change with gitlink on the new side, textconv configured, and applyTextconv opt-in', () => {
    describe('When materialisePatchFiles is called with applyTextconv: true', () => {
      it('Then the gitlink side is NOT passed to the textconv runner (synthesized content preserved)', async () => {
        // Arrange — new side is gitlink; runner must NOT be called for it
        let runnerCallCount = 0;
        const oldTransformed = utf8.encode('OLD TRANSFORMED\n');
        const runner: CommandRunner = {
          run: async () => {
            runnerCallCount++;
            // Only the old (regular) side should go through textconv
            return { exitCode: 0, stdout: oldTransformed };
          },
        };
        const ctx = createMemoryContext({ command: runner });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, 'sub diff=upper\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[diff "upper"]\n\ttextconv = tr a-z A-Z\n',
        );
        const oldOid = await writeBlob(ctx, 'old regular content\n');
        const gitlinkOid = await writeCommitAsGitlink(ctx);
        const change: TypeChangeChange = {
          type: 'type-change',
          path: 'sub' as FilePath,
          oldId: oldOid,
          newId: gitlinkOid,
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.GITLINK,
        };

        // Act
        const result = await materialisePatchFiles(ctx, [change], { applyTextconv: true });

        // Assert — old side is textconv-transformed; new (gitlink) side is synthesized, runner not called for it
        expect(result).toHaveLength(1);
        expect(result[0]?.oldContent).toEqual(oldTransformed);
        expect(result[0]?.newContent).toEqual(utf8.encode(`Subproject commit ${gitlinkOid}\n`));
        // Runner called exactly once (for the regular old side only)
        expect(runnerCallCount).toBe(1);
      });
    });
  });

  // --- Mutation-kill: materialiseRenameOrCopy pure-rename gitlink branch (L224 NoCoverage) ---

  describe('Given an R100 rename change with gitlink mode, a configured textconv driver, and applyTextconv opt-in', () => {
    describe('When materialisePatchFiles is called with applyTextconv: true', () => {
      it('Then the gitlink rawIsBinary thunk returns false (not true) — patchBinaryOverride is text not binary/numstat', async () => {
        // Arrange — pure rename (R100) of a gitlink with a real textconv driver configured.
        //   isGitlink(newMode)=true → rawIsBinary thunk MUST return false.
        //   With textconvConfigured=true and rawIsBinary=false → FORCE_TEXT (patch: 'text', numstat: 'text').
        //   The L224 mutant (? true :) would give rawIsBinary=true → TEXTCONV_BINARY_NUMSTAT
        //   (patch: 'text', numstat: 'binary'), so numstatBinaryOverride would differ.
        const runner: CommandRunner = {
          run: async () => ({ exitCode: 0, stdout: utf8.encode('UNUSED\n') }),
        };
        const ctx = createMemoryContext({ command: runner });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, 'sub diff=upper\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[diff "upper"]\n\ttextconv = tr a-z A-Z\n',
        );
        const gitlinkOid = await writeCommitAsGitlink(ctx);
        const change: RenameChange = {
          type: 'rename',
          oldPath: 'sub' as FilePath,
          newPath: 'sub' as FilePath,
          oldId: gitlinkOid,
          newId: gitlinkOid,
          oldMode: FILE_MODE.GITLINK,
          newMode: FILE_MODE.GITLINK,
          similarity: { score: MAX_SCORE, maxScore: MAX_SCORE },
        };

        // Act — applyTextconv: true exercises the pure-rename + config path (L216–L226)
        const result = await materialisePatchFiles(ctx, [change], { applyTextconv: true });

        // Assert — gitlink rawIsBinary=false → FORCE_TEXT → numstat is 'text' (not 'binary')
        expect(result).toHaveLength(1);
        expect(result[0]?.patchBinaryOverride).toBe('text');
        expect(result[0]?.numstatBinaryOverride).toBe('text');
        // Pure rename: no content fields
        expect(result[0]?.oldContent).toBeUndefined();
        expect(result[0]?.newContent).toBeUndefined();
      });
    });
  });

  // --- Mutation-kill: resolveOverrideAndCommand needsRawSniff guard ---

  describe('Given an R100 rename change with diff.<name>.binary explicitly set and a configured textconv driver', () => {
    describe('When materialisePatchFiles is called with applyTextconv: true', () => {
      it('Then the raw-content scan is skipped — a new side no blob was ever written for does not reject', async () => {
        // Arrange — driverBinary is explicit (true), so resolveBinaryOverride's own
        // driverBinary branch decides the pair WITHOUT ever reading named.rawIsBinary
        // (resolve-binary-override.ts returns before that line). needsRawSniff must
        // stay false here: were it (wrongly) true, the pure-rename branch's
        // rawIsBinary thunk would call readBlob(ctx, change.newId) — a read this test
        // makes fail by pointing newId at an oid the store never wrote, turning an
        // unnecessary scan into a thrown OBJECT_NOT_FOUND that a correctly
        // skipped-scan run never reaches.
        const runner: CommandRunner = {
          run: async () => ({ exitCode: 0, stdout: utf8.encode('UNUSED\n') }),
        };
        const ctx = createMemoryContext({ command: runner });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, 'sub diff=upper\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[diff "upper"]\n\ttextconv = tr a-z A-Z\n\tbinary = true\n',
        );
        const missingOid = 'f'.repeat(40) as ObjectId;
        const change: RenameChange = {
          type: 'rename',
          oldPath: 'sub' as FilePath,
          newPath: 'sub' as FilePath,
          oldId: missingOid,
          newId: missingOid,
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.REGULAR,
          similarity: { score: MAX_SCORE, maxScore: MAX_SCORE },
        };

        // Act
        const result = await materialisePatchFiles(ctx, [change], { applyTextconv: true });

        // Assert — resolved without ever reading the (nonexistent) blob
        expect(result).toHaveLength(1);
        expect(result[0]?.patchBinaryOverride).toBe('text');
        expect(result[0]?.numstatBinaryOverride).toBe('binary');
      });
    });
  });

  // --- Mutation-kill: materialiseRenameOrCopy sub-100% isBinary OR (L240 NoCoverage) ---

  describe('Given a sub-100% rename change with only the old side binary and textconv configured', () => {
    describe('When materialisePatchFiles is called with applyTextconv: true', () => {
      it('Then numstatBinaryOverride is binary (OR detects one-sided binary; AND would miss it)', async () => {
        // Arrange — old side has NUL (binary), new side is clean text; || must fire
        const NUL_OLD = new Uint8Array([0x68, 0x69, 0x00, 0x0a]); // "hi\0\n"
        const cleanOutput = utf8.encode('CONVERTED\n');
        const runner: CommandRunner = {
          run: async () => ({ exitCode: 0, stdout: cleanOutput }),
        };
        const ctx = createMemoryContext({ command: runner });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, 'r.f diff=up\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[diff "up"]\n\ttextconv = strip-nul\n',
        );
        const oldOid = await writeObject(ctx, {
          type: 'blob',
          id: '' as ObjectId,
          content: NUL_OLD,
        });
        const newOid = await writeBlob(ctx, 'clean text\n');
        const change: RenameChange = {
          type: 'rename',
          oldPath: 'r.f' as FilePath,
          newPath: 'r.f' as FilePath,
          oldId: oldOid,
          newId: newOid,
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.REGULAR,
          similarity: { score: MAX_SCORE - 1, maxScore: MAX_SCORE },
        };

        // Act
        const result = await materialisePatchFiles(ctx, [change], { applyTextconv: true });

        // Assert — old NUL blob → raw binary → numstatBinaryOverride = 'binary' (TEXTCONV_BINARY_NUMSTAT)
        expect(result).toHaveLength(1);
        expect(result[0]?.numstatBinaryOverride).toBe('binary');
        expect(result[0]?.patchBinaryOverride).toBe('text');
        // Both sides are textconv-transformed
        expect(result[0]?.oldContent).toEqual(cleanOutput);
        expect(result[0]?.newContent).toEqual(cleanOutput);
        // Assert — numstat carries the RAW bytes, never the converted ones
        expect(result[0]?.numstatOldContent).toEqual(NUL_OLD);
        expect(result[0]?.numstatNewContent).toEqual(utf8.encode('clean text\n'));
      });
    });
  });

  // --- Mutation-kill: materialiseModifyDifferentIds isBinary OR (L302) ---

  describe('Given a modify change with different oids where only the old side is binary and textconv configured', () => {
    describe('When materialisePatchFiles is called with applyTextconv: true', () => {
      it('Then numstatBinaryOverride is binary (OR detects one-sided binary; AND would miss it)', async () => {
        // Arrange — old side has NUL (binary), new side is clean; || must fire, && would not
        const NUL_OLD = new Uint8Array([0x77, 0x6f, 0x00, 0x0a]); // "wo\0\n"
        const cleanOutput = utf8.encode('CONVERTED\n');
        const runner: CommandRunner = {
          run: async () => ({ exitCode: 0, stdout: cleanOutput }),
        };
        const ctx = createMemoryContext({ command: runner });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, 'd.f diff=up\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[diff "up"]\n\ttextconv = strip-nul\n',
        );
        const oldOid = await writeObject(ctx, {
          type: 'blob',
          id: '' as ObjectId,
          content: NUL_OLD,
        });
        const newOid = await writeBlob(ctx, 'clean text\n');
        const change: ModifyChange = {
          type: 'modify',
          path: 'd.f' as FilePath,
          oldId: oldOid,
          newId: newOid,
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.REGULAR,
        };

        // Act
        const result = await materialisePatchFiles(ctx, [change], { applyTextconv: true });

        // Assert — old NUL blob → rawIsBinary=true (OR) → numstat binary; patch text (textconv ran)
        expect(result).toHaveLength(1);
        expect(result[0]?.numstatBinaryOverride).toBe('binary');
        expect(result[0]?.patchBinaryOverride).toBe('text');
        expect(result[0]?.oldContent).toEqual(cleanOutput);
        expect(result[0]?.newContent).toEqual(cleanOutput);
      });
    });
  });

  // --- Mutation-kill: sanitizePath truncates the textconv temp-file token to 64 chars (L52) ---

  describe('Given an add change in a directory with a long file name and textconv configured', () => {
    describe('When materialisePatchFiles is called with applyTextconv: true', () => {
      it('Then the driver input is named after the whole basename, not the directory', async () => {
        // Arrange
        let capturedPath = '';
        const runner: CommandRunner = {
          run: async (req) => {
            capturedPath = req.args?.at(-1) ?? '';
            return { exitCode: 0, stdout: utf8.encode('OUT\n') };
          },
        };
        const ctx = createMemoryContext({ command: runner });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, '*.txt diff=upper\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[diff "upper"]\n\ttextconv = tr a-z A-Z\n',
        );
        const longName = `${'a'.repeat(70)}.txt`;
        const newOid = await writeBlob(ctx, 'hello\n');
        const change: AddChange = {
          type: 'add',
          newPath: `dir/${longName}` as FilePath,
          newId: newOid,
          newMode: FILE_MODE.REGULAR,
        };

        // Act
        await materialisePatchFiles(ctx, [change], { applyTextconv: true });

        // Assert
        expect(capturedPath.endsWith(`/${longName}`)).toBe(true);
        expect(capturedPath.endsWith(`/dir/${longName}`)).toBe(false);
      });
    });
  });

  describe('Given a rename with an edit between two basenames and textconv configured', () => {
    describe('When materialisePatchFiles is called with applyTextconv: true', () => {
      it('Then each side is handed to the driver under its own basename, as git does', async () => {
        // Arrange
        const namedBy = new Map<string, string>();
        const ctx = createMemoryContext({
          command: {
            run: async (req) => {
              const file = req.args?.at(-1) ?? '';
              const content = new TextDecoder().decode(await ctx.fs.read(file));
              namedBy.set(content, file.slice(file.lastIndexOf('/') + 1));
              return { exitCode: 0, stdout: utf8.encode(content.toUpperCase()) };
            },
          },
        });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, '*.txt diff=upper\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[diff "upper"]\n\ttextconv = tr a-z A-Z\n',
        );
        const change: RenameChange = {
          type: 'rename',
          oldPath: 'old.txt' as FilePath,
          newPath: 'new.txt' as FilePath,
          oldId: await writeBlob(ctx, 'before\n'),
          newId: await writeBlob(ctx, 'after\n'),
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.REGULAR,
          similarity: { score: MAX_SCORE - 1, maxScore: MAX_SCORE },
        };
        const sut = materialisePatchFiles;

        // Act
        await sut(ctx, [change], { applyTextconv: true });

        // Assert
        const result = Object.fromEntries(namedBy);
        expect(result).toEqual({ 'before\n': 'old.txt', 'after\n': 'new.txt' });
      });
    });
  });

  // --- Mutation-kill: materialiseRenameOrCopy sub-100% rawIsBinary both-sides-clean (L247) ---

  describe('Given a sub-100% rename change with both sides clean text and textconv configured', () => {
    describe('When materialisePatchFiles is called with applyTextconv: true', () => {
      it('Then numstatBinaryOverride is text (neither side binary; forcing rawIsBinary true would flip it to binary)', async () => {
        // Arrange — both blobs are clean; rawIsBinary must be false → FORCE_TEXT
        const converted = utf8.encode('CONVERTED\n');
        const runner: CommandRunner = {
          run: async () => ({ exitCode: 0, stdout: converted }),
        };
        const ctx = createMemoryContext({ command: runner });
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, 'r.f diff=up\n');
        await ctx.fs.writeUtf8(
          `${ctx.layout.gitDir}/config`,
          '[diff "up"]\n\ttextconv = to-upper\n',
        );
        const oldOid = await writeBlob(ctx, 'clean old\n');
        const newOid = await writeBlob(ctx, 'clean new\n');
        const change: RenameChange = {
          type: 'rename',
          oldPath: 'r.f' as FilePath,
          newPath: 'r.f' as FilePath,
          oldId: oldOid,
          newId: newOid,
          oldMode: FILE_MODE.REGULAR,
          newMode: FILE_MODE.REGULAR,
          similarity: { score: MAX_SCORE - 1, maxScore: MAX_SCORE },
        };

        // Act
        const result = await materialisePatchFiles(ctx, [change], { applyTextconv: true });

        // Assert — both sides clean → rawIsBinary false → FORCE_TEXT (numstat text, not binary)
        expect(result).toHaveLength(1);
        expect(result[0]?.numstatBinaryOverride).toBe('text');
        expect(result[0]?.patchBinaryOverride).toBe('text');
        expect(result[0]?.oldContent).toEqual(converted);
        expect(result[0]?.newContent).toEqual(converted);
      });
    });
  });
});
