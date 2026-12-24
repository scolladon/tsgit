import { describe, expect, it } from 'vitest';
import type { ModifyChange } from '../../../../src/domain/diff/diff-change.js';
import type {
  DrivenPatchFile,
  PatchFile,
  PatchOptions,
} from '../../../../src/domain/diff/patch-serializer.js';
import {
  computeHunks,
  renderPatch,
  renderPatchAbbreviated,
  renderPatchWithBound,
} from '../../../../src/domain/diff/patch-serializer.js';
import { MAX_SCORE } from '../../../../src/domain/diff/similarity.js';
import { TsgitError } from '../../../../src/domain/error.js';
import type { FilePath, ObjectId } from '../../../../src/domain/objects/index.js';
import { FILE_MODE } from '../../../../src/domain/objects/index.js';

const OID_A = 'a'.repeat(40) as ObjectId;
const OID_B = 'b'.repeat(40) as ObjectId;
const OID_C = 'c'.repeat(40) as ObjectId;
const utf8 = new TextEncoder();

const addFile = (path: string, content: string, oid: ObjectId = OID_A): PatchFile => ({
  change: {
    type: 'add',
    newPath: path as FilePath,
    newId: oid,
    newMode: FILE_MODE.REGULAR,
  },
  newContent: utf8.encode(content),
});

const deleteFile = (path: string, content: string, oid: ObjectId = OID_A): PatchFile => ({
  change: {
    type: 'delete',
    oldPath: path as FilePath,
    oldId: oid,
    oldMode: FILE_MODE.REGULAR,
  },
  oldContent: utf8.encode(content),
});

const modifyFile = (
  path: string,
  oldContent: string,
  newContent: string,
  oldOid: ObjectId = OID_A,
  newOid: ObjectId = OID_B,
): PatchFile => ({
  change: {
    type: 'modify',
    path: path as FilePath,
    oldId: oldOid,
    newId: newOid,
    oldMode: FILE_MODE.REGULAR,
    newMode: FILE_MODE.REGULAR,
  },
  oldContent: utf8.encode(oldContent),
  newContent: utf8.encode(newContent),
});

const modeChangeOnly = (
  path: string,
  content: string,
  oldMode: typeof FILE_MODE.REGULAR | typeof FILE_MODE.EXECUTABLE,
  newMode: typeof FILE_MODE.REGULAR | typeof FILE_MODE.EXECUTABLE,
): PatchFile => ({
  change: {
    type: 'modify',
    path: path as FilePath,
    oldId: OID_A,
    newId: OID_A,
    oldMode,
    newMode,
  },
  oldContent: utf8.encode(content),
  newContent: utf8.encode(content),
});

const typeChangeFile = (path: string, oldText: string, newText: string): PatchFile => ({
  change: {
    type: 'type-change',
    path: path as FilePath,
    oldId: OID_A,
    newId: OID_B,
    oldMode: FILE_MODE.REGULAR,
    newMode: FILE_MODE.SYMLINK,
  },
  oldContent: utf8.encode(oldText),
  newContent: utf8.encode(newText),
});

const renameFile = (oldPath: string, newPath: string): PatchFile => ({
  change: {
    type: 'rename',
    oldPath: oldPath as FilePath,
    newPath: newPath as FilePath,
    oldId: OID_A,
    newId: OID_A,
    oldMode: FILE_MODE.REGULAR,
    newMode: FILE_MODE.REGULAR,
    similarity: { score: MAX_SCORE, maxScore: MAX_SCORE },
  },
});

describe('patch-serializer', () => {
  describe('Given an empty PatchFile array', () => {
    describe('When renderPatch is called', () => {
      it('Then returns an empty string', () => {
        // Arrange — no PatchFile entries; nothing to materialise.
        const files: ReadonlyArray<PatchFile> = [];

        // Act
        const result = renderPatch(files);

        // Assert
        expect(result).toBe('');
      });
    });
  });

  describe('Given a single-line add file change', () => {
    describe('When renderPatch is called', () => {
      it('Then emits the canonical add header with one + line', () => {
        // Arrange
        const file = addFile('hello.txt', 'hello\n', OID_B);

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/hello.txt b/hello.txt',
            'new file mode 100644',
            'index 0000000..bbbbbbb',
            '--- /dev/null',
            '+++ b/hello.txt',
            '@@ -0,0 +1 @@',
            '+hello',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a multi-line add file change', () => {
    describe('When renderPatch is called', () => {
      it('Then emits @@ -0,0 +1,N @@ with N + lines', () => {
        // Arrange
        const file = addFile('multi.txt', 'one\ntwo\nthree\n', OID_C);

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/multi.txt b/multi.txt',
            'new file mode 100644',
            'index 0000000..ccccccc',
            '--- /dev/null',
            '+++ b/multi.txt',
            '@@ -0,0 +1,3 @@',
            '+one',
            '+two',
            '+three',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given an empty-content add file change', () => {
    describe('When renderPatch is called', () => {
      it('Then ends the add block at its index line', () => {
        // Arrange
        const file = addFile('empty.txt', '', OID_A);

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/empty.txt b/empty.txt',
            'new file mode 100644',
            'index 0000000..aaaaaaa',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given an add file change whose content lacks a trailing LF', () => {
    describe('When renderPatch is called', () => {
      it('Then emits the no-newline marker after the last + line', () => {
        // Arrange
        const file = addFile('no-eol.txt', 'one\ntwo', OID_B);

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/no-eol.txt b/no-eol.txt',
            'new file mode 100644',
            'index 0000000..bbbbbbb',
            '--- /dev/null',
            '+++ b/no-eol.txt',
            '@@ -0,0 +1,2 @@',
            '+one',
            '+two',
            '\\ No newline at end of file',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a single-line delete file change', () => {
    describe('When renderPatch is called', () => {
      it('Then emits the canonical delete header with one - line', () => {
        // Arrange
        const file = deleteFile('goodbye.txt', 'goodbye\n', OID_A);

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/goodbye.txt b/goodbye.txt',
            'deleted file mode 100644',
            'index aaaaaaa..0000000',
            '--- a/goodbye.txt',
            '+++ /dev/null',
            '@@ -1 +0,0 @@',
            '-goodbye',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given an empty-content delete file change', () => {
    describe('When renderPatch is called', () => {
      it('Then ends the delete block at its index line', () => {
        // Arrange
        const file = deleteFile('empty.txt', '', OID_C);

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/empty.txt b/empty.txt',
            'deleted file mode 100644',
            'index ccccccc..0000000',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a delete file change whose content lacks a trailing LF', () => {
    describe('When renderPatch is called', () => {
      it('Then emits the no-newline marker after the last - line', () => {
        // Arrange
        const file = deleteFile('no-eol.txt', 'one\ntwo', OID_A);

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/no-eol.txt b/no-eol.txt',
            'deleted file mode 100644',
            'index aaaaaaa..0000000',
            '--- a/no-eol.txt',
            '+++ /dev/null',
            '@@ -1,2 +0,0 @@',
            '-one',
            '-two',
            '\\ No newline at end of file',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given two add changes with a custom path prefix', () => {
    describe('When renderPatch is called with pathPrefix: { old: "", new: "" }', () => {
      it('Then headers use bare paths', () => {
        // Arrange
        const file = addFile('a.txt', 'x\n', OID_A);

        // Act
        const result = renderPatch([file], { pathPrefix: { old: '', new: '' } });

        // Assert
        expect(result).toBe(
          [
            'diff --git a.txt a.txt',
            'new file mode 100644',
            'index 0000000..aaaaaaa',
            '--- /dev/null',
            '+++ a.txt',
            '@@ -0,0 +1 @@',
            '+x',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a single-line modify with no equal lines', () => {
    describe('When renderPatch is called', () => {
      it('Then emits one - and one + line under one hunk header', () => {
        // Arrange
        const file = modifyFile('foo.txt', 'old\n', 'new\n');

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/foo.txt b/foo.txt',
            'index aaaaaaa..bbbbbbb 100644',
            '--- a/foo.txt',
            '+++ b/foo.txt',
            '@@ -1 +1 @@',
            '-old',
            '+new',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a modify in the middle of a 10-line file', () => {
    describe('When renderPatch is called with default contextLines (3)', () => {
      it('Then emits one hunk with three lines of context on each side', () => {
        // Arrange
        const oldText = '1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n';
        const newText = '1\n2\n3\n4\nFOUR\n6\n7\n8\n9\n10\n';
        const file = modifyFile('lines.txt', oldText, newText);

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/lines.txt b/lines.txt',
            'index aaaaaaa..bbbbbbb 100644',
            '--- a/lines.txt',
            '+++ b/lines.txt',
            '@@ -2,7 +2,7 @@',
            ' 2',
            ' 3',
            ' 4',
            '-5',
            '+FOUR',
            ' 6',
            ' 7',
            ' 8',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given two changes separated by 1 equal line', () => {
    describe('When renderPatch is called with default contextLines (3)', () => {
      it('Then coalesces into one hunk', () => {
        // Arrange — change at line 1 + change at line 3, with line 2 in between
        const file = modifyFile('foo.txt', 'a\nb\nc\n', 'A\nb\nC\n');

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/foo.txt b/foo.txt',
            'index aaaaaaa..bbbbbbb 100644',
            '--- a/foo.txt',
            '+++ b/foo.txt',
            '@@ -1,3 +1,3 @@',
            '-a',
            '+A',
            ' b',
            '-c',
            '+C',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given two changes separated by 8 equal lines', () => {
    describe('When renderPatch is called with default contextLines (3)', () => {
      it('Then emits two hunks', () => {
        // Arrange — change at line 1, then equal lines 2-9, change at line 10.
        // Gap = 8 equal lines, > 2*3 = 6, so hunks split.
        const oldText = 'a\n2\n3\n4\n5\n6\n7\n8\n9\nz\n';
        const newText = 'A\n2\n3\n4\n5\n6\n7\n8\n9\nZ\n';
        const file = modifyFile('foo.txt', oldText, newText);

        // Act
        const result = renderPatch([file]);

        // Assert — first hunk ends after 3 context lines (2,3,4), second
        // hunk starts 3 context lines before line 10 (lines 7,8,9).
        expect(result).toBe(
          [
            'diff --git a/foo.txt b/foo.txt',
            'index aaaaaaa..bbbbbbb 100644',
            '--- a/foo.txt',
            '+++ b/foo.txt',
            '@@ -1,4 +1,4 @@',
            '-a',
            '+A',
            ' 2',
            ' 3',
            ' 4',
            '@@ -7,4 +7,4 @@ a',
            ' 7',
            ' 8',
            ' 9',
            '-z',
            '+Z',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given contextLines is 0', () => {
    describe('When renderPatch is called with a multi-line modify', () => {
      it('Then every hunk has no surrounding context', () => {
        // Arrange
        const oldText = '1\n2\n3\n4\n5\n';
        const newText = '1\n2\nTHREE\n4\n5\n';
        const file = modifyFile('foo.txt', oldText, newText);

        // Act
        const result = renderPatch([file], { contextLines: 0 });

        // Assert
        expect(result).toBe(
          [
            'diff --git a/foo.txt b/foo.txt',
            'index aaaaaaa..bbbbbbb 100644',
            '--- a/foo.txt',
            '+++ b/foo.txt',
            '@@ -3 +3 @@',
            '-3',
            '+THREE',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a modify where the old side lacks a trailing LF', () => {
    describe('When renderPatch is called', () => {
      it('Then emits the no-newline marker after the last - line', () => {
        // Arrange
        const file = modifyFile('foo.txt', 'old', 'new\n');

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/foo.txt b/foo.txt',
            'index aaaaaaa..bbbbbbb 100644',
            '--- a/foo.txt',
            '+++ b/foo.txt',
            '@@ -1 +1 @@',
            '-old',
            '\\ No newline at end of file',
            '+new',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a modify where both sides lack trailing LFs', () => {
    describe('When renderPatch is called', () => {
      it('Then emits the no-newline marker after each last line', () => {
        // Arrange
        const file = modifyFile('foo.txt', 'old', 'new');

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/foo.txt b/foo.txt',
            'index aaaaaaa..bbbbbbb 100644',
            '--- a/foo.txt',
            '+++ b/foo.txt',
            '@@ -1 +1 @@',
            '-old',
            '\\ No newline at end of file',
            '+new',
            '\\ No newline at end of file',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a modify with content change AND mode flip', () => {
    describe('When renderPatch is called', () => {
      it('Then emits old mode + new mode + index (no trailing mode) + hunks', () => {
        // Arrange
        const file: PatchFile = {
          change: {
            type: 'modify',
            path: 'foo.sh' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.EXECUTABLE,
          },
          oldContent: utf8.encode('old\n'),
          newContent: utf8.encode('new\n'),
        };

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/foo.sh b/foo.sh',
            'old mode 100644',
            'new mode 100755',
            'index aaaaaaa..bbbbbbb',
            '--- a/foo.sh',
            '+++ b/foo.sh',
            '@@ -1 +1 @@',
            '-old',
            '+new',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a mode-only modify (content identical)', () => {
    describe('When renderPatch is called', () => {
      it('Then emits old mode + new mode and nothing else', () => {
        // Arrange
        const file = modeChangeOnly('foo.sh', 'echo hi\n', FILE_MODE.REGULAR, FILE_MODE.EXECUTABLE);

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          ['diff --git a/foo.sh b/foo.sh', 'old mode 100644', 'new mode 100755', ''].join('\n'),
        );
      });
    });
  });

  describe('Given a type change from regular to symlink', () => {
    describe('When renderPatch is called', () => {
      it('Then emits two blocks: deleted file mode 100644 then new file mode 120000', () => {
        // Arrange — file→symlink type-change; git emits TWO separate diff --git blocks,
        // not a single block with old mode / new mode (that form is for same-kind mode changes).
        const file = typeChangeFile('foo', 'old contents\n', '/some/symlink/target');

        // Act
        const result = renderPatch([file]);

        // Assert — verified against real git in mktemp throwaway
        expect(result).toBe(
          [
            'diff --git a/foo b/foo',
            'deleted file mode 100644',
            'index aaaaaaa..0000000',
            '--- a/foo',
            '+++ /dev/null',
            '@@ -1 +0,0 @@',
            '-old contents',
            'diff --git a/foo b/foo',
            'new file mode 120000',
            'index 0000000..bbbbbbb',
            '--- /dev/null',
            '+++ b/foo',
            '@@ -0,0 +1 @@',
            '+/some/symlink/target',
            '\\ No newline at end of file',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a binary-to-symlink type change', () => {
    describe('When renderPatch is called', () => {
      it('Then emits delete binary block then add symlink block', () => {
        // Arrange — NUL byte in old content triggers isBinary for the delete block;
        // new content is a text symlink target so the add block is a text diff.
        // Real git emits two separate diff --git blocks just like the text case.
        const file: PatchFile = {
          change: {
            type: 'type-change',
            path: 'binfile.bin' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.SYMLINK,
          },
          oldContent: new Uint8Array([0x01, 0x00, 0x02, 0x03]),
          newContent: utf8.encode('/target/path'),
        };

        // Act
        const result = renderPatch([file]);

        // Assert — verified against real git in mktemp throwaway
        expect(result).toBe(
          [
            'diff --git a/binfile.bin b/binfile.bin',
            'deleted file mode 100644',
            'index aaaaaaa..0000000',
            'Binary files a/binfile.bin and /dev/null differ',
            'diff --git a/binfile.bin b/binfile.bin',
            'new file mode 120000',
            'index 0000000..bbbbbbb',
            '--- /dev/null',
            '+++ b/binfile.bin',
            '@@ -0,0 +1 @@',
            '+/target/path',
            '\\ No newline at end of file',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a symlink-to-binary type change', () => {
    describe('When renderPatch is called', () => {
      it('Then emits delete symlink block then add binary block', () => {
        // Arrange — old content is a text symlink target (text delete block);
        // a NUL byte in new content triggers isBinary for the add block.
        // Real git emits a full deletion then a binary addition.
        const file: PatchFile = {
          change: {
            type: 'type-change',
            path: 'swap.bin' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.SYMLINK,
            newMode: FILE_MODE.REGULAR,
          },
          oldContent: utf8.encode('/some/target'),
          newContent: new Uint8Array([0x01, 0x00, 0x02, 0x03]),
        };

        // Act
        const result = renderPatch([file]);

        // Assert — verified against real git in a mktemp throwaway
        expect(result).toBe(
          [
            'diff --git a/swap.bin b/swap.bin',
            'deleted file mode 120000',
            'index aaaaaaa..0000000',
            '--- a/swap.bin',
            '+++ /dev/null',
            '@@ -1 +0,0 @@',
            '-/some/target',
            '\\ No newline at end of file',
            'diff --git a/swap.bin b/swap.bin',
            'new file mode 100644',
            'index 0000000..bbbbbbb',
            'Binary files /dev/null and b/swap.bin differ',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a type change with no blob content on either side', () => {
    describe('When renderPatch is called', () => {
      it('Then ends both the delete and the add block at their index lines', () => {
        // Arrange — a PatchFile may omit oldContent/newContent; the renderer
        // falls back to empty bytes, yielding header-only delete + add blocks.
        const file: PatchFile = {
          change: {
            type: 'type-change',
            path: 'empty.x' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.SYMLINK,
          },
        };

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/empty.x b/empty.x',
            'deleted file mode 100644',
            'index aaaaaaa..0000000',
            'diff --git a/empty.x b/empty.x',
            'new file mode 120000',
            'index 0000000..bbbbbbb',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a pure rename change', () => {
    describe('When renderPatch is called', () => {
      it('Then emits similarity index 100% + rename from + rename to (no hunks)', () => {
        // Arrange
        const file = renameFile('old/path.txt', 'new/path.txt');

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/old/path.txt b/new/path.txt',
            'similarity index 100%',
            'rename from old/path.txt',
            'rename to new/path.txt',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a binary modify change', () => {
    describe('When renderPatch is called', () => {
      it('Then emits the Binary files ... differ block', () => {
        // Arrange — NUL byte in content triggers isBinary
        const oldBytes = new Uint8Array([0x01, 0x00, 0x02, 0x03]);
        const newBytes = new Uint8Array([0x01, 0x00, 0x02, 0x04]);
        const file: PatchFile = {
          change: {
            type: 'modify',
            path: 'logo.png' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.REGULAR,
          },
          oldContent: oldBytes,
          newContent: newBytes,
        };

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/logo.png b/logo.png',
            'index aaaaaaa..bbbbbbb 100644',
            'Binary files a/logo.png and b/logo.png differ',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a binary add change', () => {
    describe('When renderPatch is called', () => {
      it('Then emits Binary files /dev/null and b/X differ', () => {
        // Arrange
        const file: PatchFile = {
          change: {
            type: 'add',
            newPath: 'logo.png' as FilePath,
            newId: OID_B,
            newMode: FILE_MODE.REGULAR,
          },
          newContent: new Uint8Array([0x00, 0x01, 0x02]),
        };

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/logo.png b/logo.png',
            'new file mode 100644',
            'index 0000000..bbbbbbb',
            'Binary files /dev/null and b/logo.png differ',
            '',
          ].join('\n'),
        );
      });
    });
  });

  // defence-in-depth: tree-object parsers accept arbitrary non-`/` bytes in
  // entry names, so a hostile remote could ship a path/prefix/contextLines
  // combination that would smuggle forged hunks past a downstream parser, or
  // a nonsensical hunk-width option. Each row below is its own guard site;
  // the `||` in resolveContextLines gets one row per disjunct.
  describe('Given an input that fails patch-serializer validation', () => {
    describe('When renderPatch is called', () => {
      it.each([
        {
          label: 'a negative contextLines option',
          build: (): PatchFile => modifyFile('foo.txt', 'a\n', 'b\n'),
          options: { contextLines: -1 } satisfies PatchOptions,
        },
        {
          label: 'a non-integer contextLines option',
          build: (): PatchFile => modifyFile('foo.txt', 'a\n', 'b\n'),
          options: { contextLines: 1.5 } satisfies PatchOptions,
        },
        {
          label: 'a pathPrefix containing a newline',
          build: (): PatchFile => addFile('ok.txt', 'hi\n'),
          options: {
            pathPrefix: { old: 'a/', new: 'b/\nrename from /etc/passwd' },
          } satisfies PatchOptions,
        },
      ])('Then throws INVALID_DIFF_INPUT for $label', ({ build, options }) => {
        // Arrange
        const file = build();

        // Act
        let caught: unknown;
        try {
          renderPatch([file], options);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as { data?: { code?: string } } | undefined)?.data?.code).toBe(
          'INVALID_DIFF_INPUT',
        );
      });
    });
  });

  describe('Given a modify whose contents are byte-identical (synthetic — caller passed identical bytes with different ids)', () => {
    describe('When renderPatch is called', () => {
      it('Then emits header + index + --- + +++ with no hunks (groups.length === 0 path)', () => {
        // Arrange — ids differ but bytes match: renderTextBody → groupHunks
        // sees no change edits, returns no hunks. Exercises the `groups.length
        // === 0` early-return.
        const file = modifyFile('foo.txt', 'same\n', 'same\n');

        // Act
        const result = renderPatch([file]);

        // Assert — body is the header + index + --- + +++ + EOF.
        expect(result).toBe(
          [
            'diff --git a/foo.txt b/foo.txt',
            'index aaaaaaa..bbbbbbb 100644',
            '--- a/foo.txt',
            '+++ b/foo.txt',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a modify whose oldId and newId differ AND both contents are empty', () => {
    describe('When renderPatch is called', () => {
      it('Then emits header + index + --- + +++ with no hunks (edits.length === 0 path)', () => {
        // Arrange — empty/empty drives diffLines to produce a single
        // zero-range "common" hunk, so the edit stream is empty.
        const file = modifyFile('foo.txt', '', '');

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/foo.txt b/foo.txt',
            'index aaaaaaa..bbbbbbb 100644',
            '--- a/foo.txt',
            '+++ b/foo.txt',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given an add PatchFile with no newContent', () => {
    describe('When renderPatch is called', () => {
      it('Then treats it as an empty add', () => {
        // Arrange
        const file: PatchFile = {
          change: {
            type: 'add',
            newPath: 'empty.txt' as FilePath,
            newId: OID_A,
            newMode: FILE_MODE.REGULAR,
          },
        };

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/empty.txt b/empty.txt',
            'new file mode 100644',
            'index 0000000..aaaaaaa',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a delete PatchFile with no oldContent', () => {
    describe('When renderPatch is called', () => {
      it('Then treats it as an empty delete', () => {
        // Arrange
        const file: PatchFile = {
          change: {
            type: 'delete',
            oldPath: 'empty.txt' as FilePath,
            oldId: OID_A,
            oldMode: FILE_MODE.REGULAR,
          },
        };

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/empty.txt b/empty.txt',
            'deleted file mode 100644',
            'index aaaaaaa..0000000',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given an empty add forced to binary', () => {
    describe('When renderPatch is called', () => {
      it('Then ends the block at its index line', () => {
        // Arrange
        const file: PatchFile = {
          ...addFile('empty.bin', '', OID_A),
          patchBinaryOverride: 'binary',
        };
        const sut = renderPatch;

        // Act
        const result = sut([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/empty.bin b/empty.bin',
            'new file mode 100644',
            'index 0000000..aaaaaaa',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given an empty delete forced to binary', () => {
    describe('When renderPatch is called', () => {
      it('Then ends the block at its index line', () => {
        // Arrange
        const file: PatchFile = {
          ...deleteFile('empty.bin', '', OID_C),
          patchBinaryOverride: 'binary',
        };
        const sut = renderPatch;

        // Act
        const result = sut([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/empty.bin b/empty.bin',
            'deleted file mode 100644',
            'index ccccccc..0000000',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a modify PatchFile with no oldContent provided', () => {
    describe('When renderPatch is called', () => {
      it('Then treats the missing side as empty bytes', () => {
        // Arrange — exercises the `file.oldContent ?? new Uint8Array(0)`
        // fallback in renderFile.
        const file: PatchFile = {
          change: {
            type: 'modify',
            path: 'foo.txt' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.REGULAR,
          },
          newContent: utf8.encode('hi\n'),
        };

        // Act
        const result = renderPatch([file]);

        // Assert — old side acts like an empty file; one `+hi` line emitted.
        expect(result).toBe(
          [
            'diff --git a/foo.txt b/foo.txt',
            'index aaaaaaa..bbbbbbb 100644',
            '--- a/foo.txt',
            '+++ b/foo.txt',
            '@@ -0,0 +1 @@',
            '+hi',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a modify PatchFile with no newContent provided', () => {
    describe('When renderPatch is called', () => {
      it('Then treats the missing side as empty bytes', () => {
        // Arrange — exercises the `file.newContent ?? new Uint8Array(0)`
        // fallback in renderFile.
        const file: PatchFile = {
          change: {
            type: 'modify',
            path: 'foo.txt' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.REGULAR,
          },
          oldContent: utf8.encode('bye\n'),
        };

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/foo.txt b/foo.txt',
            'index aaaaaaa..bbbbbbb 100644',
            '--- a/foo.txt',
            '+++ b/foo.txt',
            '@@ -1 +0,0 @@',
            '-bye',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a modify whose old side is empty and new side is binary (synthetic edge case)', () => {
    describe('When renderPatch is called', () => {
      it('Then names both sides of the binary modify', () => {
        // Arrange — a modify has both sides, however short one is.
        const file: PatchFile = {
          change: {
            type: 'modify',
            path: 'logo.png' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.REGULAR,
          },
          oldContent: new Uint8Array(0),
          newContent: new Uint8Array([0x00, 0x01, 0x02]),
        };

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/logo.png b/logo.png',
            'index aaaaaaa..bbbbbbb 100644',
            'Binary files a/logo.png and b/logo.png differ',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a modify whose new side is empty and old side is binary (synthetic edge case)', () => {
    describe('When renderPatch is called', () => {
      it('Then names both sides of the binary modify', () => {
        // Arrange — the mirror: the new side is the empty one.
        const file: PatchFile = {
          change: {
            type: 'modify',
            path: 'logo.png' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.REGULAR,
          },
          oldContent: new Uint8Array([0x00, 0x01, 0x02]),
          newContent: new Uint8Array(0),
        };

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/logo.png b/logo.png',
            'index aaaaaaa..bbbbbbb 100644',
            'Binary files a/logo.png and b/logo.png differ',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a modify where the last shared line lacks trailing LF on both sides', () => {
    describe('When renderPatch is called', () => {
      it('Then emits the no-newline marker as the trailing body element', () => {
        // Arrange — change line 1 only; last lines `b`, `c` are byte-identical
        // and lack trailing LF on both sides. The marker must surface as the
        // final body element regardless of which line Myers labels as
        // context vs. the no-op tail.
        const file = modifyFile('foo.txt', 'a\nb\nc', 'A\nb\nc');

        // Act
        const result = renderPatch([file]);

        // Assert — Decoupled from Myers' specific labelling: the marker is
        // the last non-empty line, immediately after the last body line.
        const lines = result.split('\n');
        expect(lines.at(-1)).toBe(''); // trailing newline
        expect(lines.at(-2)).toBe('\\ No newline at end of file');
        // And it must be preceded by a body line carrying either side's last
        // textual content (`c`) — context, delete, or insert — never blank.
        const beforeMarker = lines.at(-3) ?? '';
        expect(beforeMarker.length).toBeGreaterThan(0);
        expect(' -+'.includes(beforeMarker[0] ?? '')).toBe(true);
        // The full header pieces are still produced.
        expect(result).toContain('diff --git a/foo.txt b/foo.txt');
        expect(result).toContain('index aaaaaaa..bbbbbbb 100644');
        expect(result).toContain('--- a/foo.txt');
        expect(result).toContain('+++ b/foo.txt');
      });
    });
  });

  describe('Given a pure insertion at the end with contextLines=0', () => {
    describe('When renderPatch is called', () => {
      it('Then emits a hunk with oldLen=0 anchored at the prior line', () => {
        // Arrange — appending `b` after the only line `a`. With contextLines=0
        // the slice carries one insert; oldLen=0 forces the zero-length-anchor
        // branch in computeRange.
        const file = modifyFile('foo.txt', 'a\n', 'a\nb\n');

        // Act
        const result = renderPatch([file], { contextLines: 0 });

        // Assert
        expect(result).toBe(
          [
            'diff --git a/foo.txt b/foo.txt',
            'index aaaaaaa..bbbbbbb 100644',
            '--- a/foo.txt',
            '+++ b/foo.txt',
            '@@ -1,0 +2 @@ a',
            '+b',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a pure deletion at the end with contextLines=0', () => {
    describe('When renderPatch is called', () => {
      it('Then emits a hunk with newLen=0 anchored at the prior line', () => {
        // Arrange — symmetric to the insertion case: forces newLen=0 in
        // computeRange.
        const file = modifyFile('foo.txt', 'a\nb\n', 'a\n');

        // Act
        const result = renderPatch([file], { contextLines: 0 });

        // Assert
        expect(result).toBe(
          [
            'diff --git a/foo.txt b/foo.txt',
            'index aaaaaaa..bbbbbbb 100644',
            '--- a/foo.txt',
            '+++ b/foo.txt',
            '@@ -2 +1,0 @@ a',
            '-b',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a binary delete change', () => {
    describe('When renderPatch is called', () => {
      it('Then emits Binary files a/X and /dev/null differ', () => {
        // Arrange
        const file: PatchFile = {
          change: {
            type: 'delete',
            oldPath: 'logo.png' as FilePath,
            oldId: OID_A,
            oldMode: FILE_MODE.REGULAR,
          },
          oldContent: new Uint8Array([0x00, 0x01, 0x02]),
        };

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/logo.png b/logo.png',
            'deleted file mode 100644',
            'index aaaaaaa..0000000',
            'Binary files a/logo.png and /dev/null differ',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a sub-100% rename change with text content', () => {
    describe('When renderPatch is called', () => {
      it('Then emits similarity index + rename from/to + index line + hunk body', () => {
        // Arrange — same-mode rename, old/new ids differ, score < MAX_SCORE
        const oldContent = utf8.encode('line 00\nline 01\nline 02\n');
        const newContent = utf8.encode('CHANGED\nline 01\nline 02\n');
        const file: PatchFile = {
          change: {
            type: 'rename',
            oldPath: 'original.txt' as FilePath,
            newPath: 'moved.txt' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.REGULAR,
            similarity: { score: 52200, maxScore: MAX_SCORE }, // toSimilarityPercent → 87
          },
          oldContent,
          newContent,
        };

        // Act
        const result = renderPatch([file]);

        // Assert — header + similarity index 87% + rename from/to + index (with mode) + hunk
        expect(result).toBe(
          [
            'diff --git a/original.txt b/moved.txt',
            'similarity index 87%',
            'rename from original.txt',
            'rename to moved.txt',
            'index aaaaaaa..bbbbbbb 100644',
            '--- a/original.txt',
            '+++ b/moved.txt',
            '@@ -1,3 +1,3 @@',
            '-line 00',
            '+CHANGED',
            ' line 01',
            ' line 02',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a sub-100% rename change whose hydrated content is absent', () => {
    describe('When renderPatch is called', () => {
      it('Then emits the header and index line with an empty body (no hunk)', () => {
        // Arrange — a two-path change below MAX_SCORE with neither side hydrated;
        // the serializer treats absent content as empty rather than throwing.
        const file: PatchFile = {
          change: {
            type: 'rename',
            oldPath: 'original.txt' as FilePath,
            newPath: 'moved.txt' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.REGULAR,
            similarity: { score: 52200, maxScore: MAX_SCORE },
          },
        };

        // Act
        const result = renderPatch([file]);

        // Assert — header + index + the diff body markers, but no `@@` hunk
        expect(result).toBe(
          [
            'diff --git a/original.txt b/moved.txt',
            'similarity index 87%',
            'rename from original.txt',
            'rename to moved.txt',
            'index aaaaaaa..bbbbbbb 100644',
            '--- a/original.txt',
            '+++ b/moved.txt',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a sub-100% rename whose content differs only by a blank line', () => {
    describe('When renderPatch is called with ignoreBlankLines', () => {
      it('Then keeps the rename header and index line but emits no hunk body', () => {
        // Arrange — a real rename (oldId !== newId) whose only content change is an
        // inserted blank line; under ignoreBlankLines the body is fully suppressed,
        // but git keeps the rename header + index line.
        const file: PatchFile = {
          change: {
            type: 'rename',
            oldPath: 'original.txt' as FilePath,
            newPath: 'moved.txt' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.REGULAR,
            similarity: { score: 52200, maxScore: MAX_SCORE },
          },
          oldContent: utf8.encode('alpha\nbeta\ngamma\n'),
          newContent: utf8.encode('alpha\nbeta\n\ngamma\n'),
        };

        // Act
        const result = renderPatch([file], { ignoreBlankLines: true });

        // Assert — rename header + index kept; no ---/+++ markers and no @@ hunk
        expect(result).toContain('rename from original.txt');
        expect(result).toContain('rename to moved.txt');
        expect(result).toContain('index aaaaaaa..bbbbbbb 100644');
        expect(result).not.toContain('@@');
        expect(result).not.toContain('--- a/');
        expect(result).not.toContain('+++ b/');
      });
    });
  });

  describe('Given a mode-change + sub-100% rename', () => {
    describe('When renderPatch is called', () => {
      it('Then emits old mode / new mode BEFORE similarity index, and index line WITHOUT trailing mode', () => {
        // Arrange — modes differ: preamble precedes similarity; index omits mode suffix
        const oldContent = utf8.encode('#!/bin/sh\necho hi\n');
        const newContent = utf8.encode('#!/bin/sh\necho hello\n');
        const file: PatchFile = {
          change: {
            type: 'rename',
            oldPath: 'run.sh' as FilePath,
            newPath: 'run-new.sh' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.EXECUTABLE,
            similarity: { score: 42600, maxScore: MAX_SCORE }, // toSimilarityPercent → 71
          },
          oldContent,
          newContent,
        };

        // Act
        const result = renderPatch([file]);

        // Assert — mode preamble BEFORE similarity; index line NO trailing mode
        expect(result).toBe(
          [
            'diff --git a/run.sh b/run-new.sh',
            'old mode 100644',
            'new mode 100755',
            'similarity index 71%',
            'rename from run.sh',
            'rename to run-new.sh',
            'index aaaaaaa..bbbbbbb',
            '--- a/run.sh',
            '+++ b/run-new.sh',
            '@@ -1,2 +1,2 @@',
            ' #!/bin/sh',
            '-echo hi',
            '+echo hello',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a pure rename change at MAX_SCORE', () => {
    describe('When renderPatch is called', () => {
      it('Then emits exactly 4 header lines with no index line and no hunk', () => {
        // Arrange — score === MAX_SCORE, so the block is header-only
        const file = renameFile('old/path.txt', 'new/path.txt');

        // Act
        const result = renderPatch([file]);

        // Assert — byte-identical to the pre-slice-4 output
        expect(result).toBe(
          [
            'diff --git a/old/path.txt b/new/path.txt',
            'similarity index 100%',
            'rename from old/path.txt',
            'rename to new/path.txt',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a sub-100% rename change with binary content', () => {
    describe('When renderPatch is called', () => {
      it('Then emits similarity + rename from/to + index + Binary files differ', () => {
        // Arrange — binary bytes (contain NUL) trigger isBinary path
        const binaryOld = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
        const binaryNew = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02]);
        const file: PatchFile = {
          change: {
            type: 'rename',
            oldPath: 'logo.png' as FilePath,
            newPath: 'icon.png' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.REGULAR,
            similarity: { score: 30000, maxScore: MAX_SCORE }, // toSimilarityPercent → 50
          },
          oldContent: binaryOld,
          newContent: binaryNew,
        };

        // Act
        const result = renderPatch([file]);

        // Assert — binary rename: index line present (same mode) + Binary files differ
        expect(result).toBe(
          [
            'diff --git a/logo.png b/icon.png',
            'similarity index 50%',
            'rename from logo.png',
            'rename to icon.png',
            'index aaaaaaa..bbbbbbb 100644',
            'Binary files a/logo.png and b/icon.png differ',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a sub-100% copy change with text content', () => {
    describe('When renderPatch is called', () => {
      it('Then emits copy from/copy to instead of rename from/to, plus index line and hunk', () => {
        // Arrange — C072 shape: same-mode copy, old/new ids differ, score < MAX_SCORE
        const oldContent = utf8.encode('line 00\nline 01\nline 02\nline 03\n');
        const newContent = utf8.encode('line 00\nline 01\nCHANGED\nline 03\n');
        const file: PatchFile = {
          change: {
            type: 'copy',
            oldPath: 'source.txt' as FilePath,
            newPath: 'dest.txt' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.REGULAR,
            similarity: { score: 43200, maxScore: MAX_SCORE }, // toSimilarityPercent → 72
          },
          oldContent,
          newContent,
        };

        // Act
        const result = renderPatch([file]);

        // Assert — header + similarity index 72% + copy from/to + index (with mode) + hunk
        expect(result).toBe(
          [
            'diff --git a/source.txt b/dest.txt',
            'similarity index 72%',
            'copy from source.txt',
            'copy to dest.txt',
            'index aaaaaaa..bbbbbbb 100644',
            '--- a/source.txt',
            '+++ b/dest.txt',
            '@@ -1,4 +1,4 @@',
            ' line 00',
            ' line 01',
            '-line 02',
            '+CHANGED',
            ' line 03',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given an exact copy (score === MAX_SCORE)', () => {
    describe('When renderPatch is called', () => {
      it('Then emits only the header + similarity 100% + copy from/to (no index line, no hunk)', () => {
        // Arrange — C100: content byte-identical
        const file: PatchFile = {
          change: {
            type: 'copy',
            oldPath: 'original.txt' as FilePath,
            newPath: 'copied.txt' as FilePath,
            oldId: OID_A,
            newId: OID_A,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.REGULAR,
            similarity: { score: MAX_SCORE, maxScore: MAX_SCORE },
          },
        };

        // Act
        const result = renderPatch([file]);

        // Assert — C100: no index line, no hunk; 4 lines only (diff + similarity + from + to)
        expect(result).toBe(
          [
            'diff --git a/original.txt b/copied.txt',
            'similarity index 100%',
            'copy from original.txt',
            'copy to copied.txt',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a broken modify with fully-disjoint content (dissimilarity index 100%)', () => {
    describe('When renderPatch is called', () => {
      it('Then emits dissimilarity index 100% + index line + full D/A hunk (matrix B1)', () => {
        // Arrange — broken = { score: MAX_SCORE, maxScore: MAX_SCORE } (100% dissimilarity)
        const oldContent = utf8.encode('old line 1\nold line 2\n');
        const newContent = utf8.encode('new line A\nnew line B\n');
        const file: PatchFile = {
          change: {
            type: 'modify',
            path: 'rewrite.txt' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.REGULAR,
            broken: { score: MAX_SCORE, maxScore: MAX_SCORE },
          },
          oldContent,
          newContent,
        };

        // Act
        const result = renderPatch([file]);

        // Assert — dissimilarity index 100% replaces the normal index-predecessor;
        // index line carries mode (same oldMode/newMode); full D/A hunk follows.
        expect(result).toBe(
          [
            'diff --git a/rewrite.txt b/rewrite.txt',
            'dissimilarity index 100%',
            'index aaaaaaa..bbbbbbb 100644',
            '--- a/rewrite.txt',
            '+++ b/rewrite.txt',
            '@@ -1,2 +1,2 @@',
            '-old line 1',
            '-old line 2',
            '+new line A',
            '+new line B',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a non-broken modify (regression pin)', () => {
    describe('When renderPatch is called', () => {
      it('Then emits the normal index line (no dissimilarity line) byte-identical to before', () => {
        // Arrange — plain modify: no broken field; must be byte-identical to today
        const file = modifyFile('foo.txt', 'old\n', 'new\n');

        // Act
        const result = renderPatch([file]);

        // Assert — no dissimilarity line; normal index line
        expect(result).not.toContain('dissimilarity index');
        expect(result).toBe(
          [
            'diff --git a/foo.txt b/foo.txt',
            'index aaaaaaa..bbbbbbb 100644',
            '--- a/foo.txt',
            '+++ b/foo.txt',
            '@@ -1 +1 @@',
            '-old',
            '+new',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a broken modify with a specific dissimilarity percent', () => {
    describe('When renderPatch is called', () => {
      it('Then emits dissimilarity index <p>% with the correct truncated percent', () => {
        // Arrange — broken.score = 39600 → toSimilarityPercent(39600) = 66
        const oldContent = utf8.encode('alpha\nbeta\ngamma\n');
        const newContent = utf8.encode('delta\nepsilon\nzeta\n');
        const file: PatchFile = {
          change: {
            type: 'modify',
            path: 'file.txt' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.REGULAR,
            broken: { score: 39600, maxScore: MAX_SCORE }, // toSimilarityPercent(39600) = 66
          },
          oldContent,
          newContent,
        };

        // Act
        const result = renderPatch([file]);

        // Assert — full byte-equality: dissimilarity index 66% (truncated, not rounded),
        // followed by the index line and the complete D/A hunk.
        expect(result).toBe(
          [
            'diff --git a/file.txt b/file.txt',
            'dissimilarity index 66%',
            'index aaaaaaa..bbbbbbb 100644',
            '--- a/file.txt',
            '+++ b/file.txt',
            '@@ -1,3 +1,3 @@',
            '-alpha',
            '-beta',
            '-gamma',
            '+delta',
            '+epsilon',
            '+zeta',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a broken modify with binary content', () => {
    describe('When renderPatch is called', () => {
      it('Then emits dissimilarity index line followed by binary files differ', () => {
        // Arrange — binary bytes contain NUL (0x00) which triggers isBinary path
        const oldContent = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
        const newContent = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02]);
        const file: PatchFile = {
          change: {
            type: 'modify',
            path: 'image.png' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.REGULAR,
            broken: { score: MAX_SCORE, maxScore: MAX_SCORE },
          },
          oldContent,
          newContent,
        };

        // Act
        const result = renderPatch([file]);

        // Assert — full byte-equality: dissimilarity line precedes binary block.
        expect(result).toBe(
          [
            'diff --git a/image.png b/image.png',
            'dissimilarity index 100%',
            'index aaaaaaa..bbbbbbb 100644',
            'Binary files a/image.png and b/image.png differ',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a broken modify whose mode also changed', () => {
    describe('When renderPatch is called', () => {
      it('Then emits index line without mode suffix (differing-mode branch)', () => {
        // Arrange — oldMode ≠ newMode; index line omits the mode suffix
        const oldContent = utf8.encode('alpha\n');
        const newContent = utf8.encode('beta\n');
        const file: PatchFile = {
          change: {
            type: 'modify',
            path: 'script.sh' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.EXECUTABLE,
            broken: { score: MAX_SCORE, maxScore: MAX_SCORE },
          },
          oldContent,
          newContent,
        };

        // Act
        const result = renderPatch([file]);

        // Assert — index line has no trailing mode when modes differ
        expect(result).toContain('dissimilarity index 100%');
        // mode suffix absent: "index aaa..bbb" not "index aaa..bbb 100644"
        expect(result).toContain('index aaaaaaa..bbbbbbb\n');
      });
    });
  });

  describe('Given a broken modify where only the new content is binary', () => {
    describe('When renderPatch is called', () => {
      it('Then emits Binary files differ (single binary side is sufficient)', () => {
        // Arrange — old side is text, new side contains NUL → isBinary(new) is true.
        // The || guard at line 510 fires on the binary side alone; && would miss it.
        const textOld = utf8.encode('plain text\n');
        const binaryNew = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
        const file: PatchFile = {
          change: {
            type: 'modify',
            path: 'image.png' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.REGULAR,
            broken: { score: MAX_SCORE, maxScore: MAX_SCORE },
          },
          oldContent: textOld,
          newContent: binaryNew,
        };

        // Act
        const result = renderPatch([file]);

        // Assert — binary new side triggers the binary path even when old is text
        expect(result).toContain('Binary files a/image.png and b/image.png differ');
        // No hunk markers should appear (binary path returns early)
        expect(result).not.toContain('@@');
      });
    });
  });

  describe('Given a sub-100% rename change where only the new content is binary', () => {
    describe('When renderPatch is called', () => {
      it('Then emits Binary files differ (single binary side is sufficient)', () => {
        // Arrange — old side is text, new side contains NUL → isBinary(new) is true.
        // The || guard fires on the binary side alone; && would miss it (old is not binary).
        const textOld = utf8.encode('plain text file\n');
        const binaryNew = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]);
        const file: PatchFile = {
          change: {
            type: 'rename',
            oldPath: 'readme.txt' as FilePath,
            newPath: 'logo.png' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.REGULAR,
            similarity: { score: 0, maxScore: MAX_SCORE },
          },
          oldContent: textOld,
          newContent: binaryNew,
        };

        // Act
        const result = renderPatch([file]);

        // Assert — binary new side triggers the binary path even when old is text
        expect(result).toContain('Binary files a/readme.txt and b/logo.png differ');
        // No hunk markers should appear (binary path returns early)
        expect(result).not.toContain('@@');
      });
    });
  });

  describe('Given a lineKey patch option', () => {
    describe('When renderPatch is called with mode:all on a file with a ws-only and a real change (#M1)', () => {
      it('Then renders the ws-only line as context with the post-image bytes and the real change as delete/insert', () => {
        // Arrange — ws-only line:  "  ws" → "    ws" (only whitespace change)
        // real line: "real" → "REAL" (content change)
        const file = modifyFile('f.txt', '  ws\nreal\n', '    ws\nREAL\n');

        // Act
        const result = renderPatch([file], { lineKey: { mode: 'all', ignoreCrAtEol: false } });

        // Assert — the ws-only line is context (single-space prefix) carrying the
        // NEW-side bytes "    ws" (git emits context from the post-image);
        // the real line appears as a delete/insert pair.
        expect(result).toBe(
          [
            'diff --git a/f.txt b/f.txt',
            'index aaaaaaa..bbbbbbb 100644',
            '--- a/f.txt',
            '+++ b/f.txt',
            '@@ -1,2 +1,2 @@',
            '     ws',
            '-real',
            '+REAL',
            '',
          ].join('\n'),
        );
      });
    });

    describe('When renderPatch is called with mode:all on a tab-vs-space ws-only context line', () => {
      it('Then the context line carries the post-image spaces, not the pre-image tabs', () => {
        // Arrange — old has two tabs, new has four spaces before "ws"; equal under
        // mode:all, so the line is context. The bytes disambiguate which side wins.
        const file = modifyFile('t.txt', '\t\tws\nreal\n', '    ws\nREAL\n');

        // Act
        const result = renderPatch([file], { lineKey: { mode: 'all', ignoreCrAtEol: false } });

        // Assert — context line is the new-side "    ws" (4 spaces), never "\t\tws".
        expect(result).toContain('\n     ws\n');
        expect(result).not.toContain('\t\tws');
      });
    });

    describe('When computeHunks is called with 3 args (range-diff/patch-id compatibility)', () => {
      it('Then returns byte-identical hunks to the no-options call', () => {
        // Arrange — 3-arg call must compile unchanged and produce the same hunks
        const oldBytes = utf8.encode('line1\nline2\n');
        const newBytes = utf8.encode('line1\nchanged\n');

        // Act
        const implicitOptionsResult = computeHunks(oldBytes, newBytes, 3);
        const explicitOptionsResult = computeHunks(oldBytes, newBytes, 3, {});

        // Assert — byte-identical results for both call forms
        expect(implicitOptionsResult).toEqual(explicitOptionsResult);
      });
    });

    describe('When renderPatch is called with no options', () => {
      it('Then produces output byte-identical to the default (regression guard)', () => {
        // Arrange — a file with whitespace differences
        const file = modifyFile('reg.txt', 'old  \n', 'new  \n');

        // Act
        const implicitOptionsResult = renderPatch([file]);
        const explicitOptionsResult = renderPatch([file], {});

        // Assert — both call forms are identical
        expect(implicitOptionsResult).toBe(explicitOptionsResult);
      });
    });
  });

  describe('Given ignoreBlankLines', () => {
    describe('When renderPatch fully suppresses the diff body', () => {
      it.each([
        {
          path: 'blank.txt',
          oldContent: 'a\n',
          newContent: 'a\n\n',
          options: { ignoreBlankLines: true } satisfies PatchOptions,
          scenario: '#BL1 — a blank-only modify returns an empty document (no header, no hunk)',
        },
        {
          path: 'both.txt',
          oldContent: 'x y\n',
          newContent: 'x  y\n\n',
          options: {
            lineKey: { mode: 'all', ignoreCrAtEol: false },
            ignoreBlankLines: true,
          } satisfies PatchOptions,
          scenario:
            'a lineKey and ignoreBlankLines combined both apply, and a ws-only + blank-only change yields an empty document',
        },
        {
          path: 'eof.txt',
          oldContent: 'a\n',
          newContent: 'a\n   ',
          options: {
            lineKey: { mode: 'all', ignoreCrAtEol: false },
            ignoreBlankLines: true,
          } satisfies PatchOptions,
          scenario:
            'a spaces-only unterminated last line is treated as blank and the body is suppressed',
        },
      ])('Then $scenario', ({ path, oldContent, newContent, options }) => {
        // Arrange
        const file = modifyFile(path, oldContent, newContent);

        // Act
        const result = renderPatch([file], options);

        // Assert
        expect(result).toBe('');
      });
    });

    describe('When renderPatch is called on a blank insert + real change (#BL2)', () => {
      it('Then keeps the real change hunk and drops only the blank group', () => {
        // Arrange — one blank line added AND a real line changed
        const file = modifyFile('mixed.txt', 'a\nb\n', 'a\n\nB\n');

        // Act
        const result = renderPatch([file], { ignoreBlankLines: true });

        // Assert — #BL2: diff --git header present, real change hunk emitted
        expect(result).toContain('diff --git');
        expect(result).toContain('-b');
        expect(result).toContain('+B');
      });
    });

    describe('When renderPatch is called on a blank-only modify with no options', () => {
      it('Then emits the full diff with the blank hunk (default unchanged)', () => {
        // Arrange — default (no ignoreBlankLines) must emit the blank-line hunk
        const file = modifyFile('blank.txt', 'a\n', 'a\n\n');

        // Act
        const result = renderPatch([file]);

        // Assert — hunk is present (regression guard — ignoreBlankLines inactive)
        expect(result).toContain('diff --git');
        expect(result).toContain('@@');
      });
    });

    describe('When renderPatch is called on a blank-only modify without ignoreBlankLines active', () => {
      it.each([
        {
          options: { lineKey: { mode: 'all', ignoreCrAtEol: false } } satisfies PatchOptions,
          scenario: 'the blank hunk is emitted (lineKey alone never suppresses blanks)',
        },
        {
          options: {} satisfies PatchOptions,
          scenario: 'the blank hunk is emitted ({} carries no suppression)',
        },
      ])('Then $scenario', ({ options }) => {
        // Arrange — opts is defined but ignoreBlankLines is never set
        const file = modifyFile('blank.txt', 'a\n', 'a\n\n');

        // Act
        const result = renderPatch([file], options);

        // Assert
        expect(result).toContain('@@');
      });
    });

    describe('When a blank context line sits between changes under ignoreBlankLines', () => {
      it('Then the blank context line is kept in the hunk body', () => {
        // Arrange — line 2 is an unchanged blank (context); b→B is a real change.
        const file = modifyFile('ctx.txt', 'a\n\nb\n', 'a\n\nB\n');

        // Act
        const result = renderPatch([file], { ignoreBlankLines: true });

        // Assert — the blank context line (a single space) survives suppression
        expect(result).toContain('\n \n');
      });
    });

    describe('When a renamed file still has a real content change under ignoreBlankLines', () => {
      it('Then the rename header keeps its ---/+++ body and hunk', () => {
        // Arrange — a rename whose body has a non-blank change must not be
        // body-suppressed just because ignoreBlankLines is on.
        const file: PatchFile = {
          change: {
            type: 'rename',
            oldPath: 'orig.txt' as FilePath,
            newPath: 'moved.txt' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.REGULAR,
            similarity: { score: 52200, maxScore: MAX_SCORE },
          },
          oldContent: utf8.encode('line 00\nline 01\nline 02\n'),
          newContent: utf8.encode('CHANGED\nline 01\nline 02\n'),
        };

        // Act
        const result = renderPatch([file], { ignoreBlankLines: true });

        // Assert — body is preserved (header alone is not enough)
        expect(result).toContain('--- a/orig.txt');
        expect(result).toContain('+++ b/moved.txt');
        expect(result).toContain('+CHANGED');
      });
    });
  });

  // Gitlink / submodule rendering pins
  // These tests prove the existing serializer renders synthesized
  // `Subproject commit <oid>\n` content byte-faithfully without any
  // serializer change.  OIDs use clean repeating-digit values so the
  // index-line abbrev is predictable via shortOid (first 7 chars).

  const GL1 = '1'.repeat(40) as ObjectId;
  const GL2 = '2'.repeat(40) as ObjectId;

  describe('Given a pure gitlink add (A1 pin)', () => {
    describe('When renderPatch is called', () => {
      it('Then emits a single new-file-mode-160000 block with Subproject commit body', () => {
        // Arrange
        const file: PatchFile = {
          change: {
            type: 'add',
            newPath: 'sub' as FilePath,
            newId: GL1,
            newMode: FILE_MODE.GITLINK,
          },
          newContent: utf8.encode(`Subproject commit ${GL1}\n`),
        };

        // Act
        const result = renderPatch([file]);

        // Assert — the golden a real git add of a submodule produces
        expect(result).toBe(
          [
            'diff --git a/sub b/sub',
            'new file mode 160000',
            'index 0000000..1111111',
            '--- /dev/null',
            '+++ b/sub',
            '@@ -0,0 +1 @@',
            `+Subproject commit ${GL1}`,
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a pure gitlink delete (DEL1 pin)', () => {
    describe('When renderPatch is called', () => {
      it('Then emits a single deleted-file-mode-160000 block with Subproject commit body', () => {
        // Arrange
        const file: PatchFile = {
          change: {
            type: 'delete',
            oldPath: 'sub' as FilePath,
            oldId: GL1,
            oldMode: FILE_MODE.GITLINK,
          },
          oldContent: utf8.encode(`Subproject commit ${GL1}\n`),
        };

        // Act
        const result = renderPatch([file]);

        // Assert — DEL1 golden
        expect(result).toBe(
          [
            'diff --git a/sub b/sub',
            'deleted file mode 160000',
            'index 1111111..0000000',
            '--- a/sub',
            '+++ /dev/null',
            '@@ -1 +0,0 @@',
            `-Subproject commit ${GL1}`,
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a gitlink-to-gitlink modify / pointer bump (M pin)', () => {
    describe('When renderPatch is called', () => {
      it('Then emits a single index-160000 block with -/+ Subproject commit lines', () => {
        // Arrange
        const file: PatchFile = {
          change: {
            type: 'modify',
            path: 'sm' as FilePath,
            oldId: GL1,
            newId: GL2,
            oldMode: FILE_MODE.GITLINK,
            newMode: FILE_MODE.GITLINK,
          },
          oldContent: utf8.encode(`Subproject commit ${GL1}\n`),
          newContent: utf8.encode(`Subproject commit ${GL2}\n`),
        };

        // Act
        const result = renderPatch([file]);

        // Assert — M golden (modePreamble equal-modes form)
        expect(result).toBe(
          [
            'diff --git a/sm b/sm',
            'index 1111111..2222222 160000',
            '--- a/sm',
            '+++ b/sm',
            '@@ -1 +1 @@',
            `-Subproject commit ${GL1}`,
            `+Subproject commit ${GL2}`,
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a type-change from regular to gitlink (D1 pin)', () => {
    describe('When renderPatch is called', () => {
      it('Then emits two blocks: deleted-file-100644 then new-file-160000', () => {
        // Arrange — oldMode 100644 / newMode 160000; blob side uses OID_C
        const file: PatchFile = {
          change: {
            type: 'type-change',
            path: 'fg' as FilePath,
            oldId: OID_C,
            newId: GL1,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.GITLINK,
          },
          oldContent: utf8.encode('regular content\n'),
          newContent: utf8.encode(`Subproject commit ${GL1}\n`),
        };

        // Act
        const result = renderPatch([file]);

        // Assert — D1 golden
        expect(result).toBe(
          [
            'diff --git a/fg b/fg',
            'deleted file mode 100644',
            'index ccccccc..0000000',
            '--- a/fg',
            '+++ /dev/null',
            '@@ -1 +0,0 @@',
            '-regular content',
            'diff --git a/fg b/fg',
            'new file mode 160000',
            'index 0000000..1111111',
            '--- /dev/null',
            '+++ b/fg',
            '@@ -0,0 +1 @@',
            `+Subproject commit ${GL1}`,
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a type-change from gitlink to regular (D2 pin)', () => {
    describe('When renderPatch is called', () => {
      it('Then emits two blocks: deleted-file-160000 then new-file-100644', () => {
        // Arrange — oldMode 160000 / newMode 100644; blob side uses OID_C
        const file: PatchFile = {
          change: {
            type: 'type-change',
            path: 'gf' as FilePath,
            oldId: GL1,
            newId: OID_C,
            oldMode: FILE_MODE.GITLINK,
            newMode: FILE_MODE.REGULAR,
          },
          oldContent: utf8.encode(`Subproject commit ${GL1}\n`),
          newContent: utf8.encode('regular content\n'),
        };

        // Act
        const result = renderPatch([file]);

        // Assert — D2 golden
        expect(result).toBe(
          [
            'diff --git a/gf b/gf',
            'deleted file mode 160000',
            'index 1111111..0000000',
            '--- a/gf',
            '+++ /dev/null',
            '@@ -1 +0,0 @@',
            `-Subproject commit ${GL1}`,
            'diff --git a/gf b/gf',
            'new file mode 100644',
            'index 0000000..ccccccc',
            '--- /dev/null',
            '+++ b/gf',
            '@@ -0,0 +1 @@',
            '+regular content',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a type-change from symlink to gitlink (D3 pin)', () => {
    describe('When renderPatch is called', () => {
      it('Then emits two blocks: deleted-file-120000 (with no-newline marker) then new-file-160000 (no marker)', () => {
        // Arrange — symlink side has no trailing LF; gitlink side does
        const file: PatchFile = {
          change: {
            type: 'type-change',
            path: 'sg' as FilePath,
            oldId: OID_C,
            newId: GL1,
            oldMode: FILE_MODE.SYMLINK,
            newMode: FILE_MODE.GITLINK,
          },
          oldContent: utf8.encode('target'),
          newContent: utf8.encode(`Subproject commit ${GL1}\n`),
        };

        // Act
        const result = renderPatch([file]);

        // Assert — D3 golden (symlink delete carries \\ No newline marker)
        expect(result).toBe(
          [
            'diff --git a/sg b/sg',
            'deleted file mode 120000',
            'index ccccccc..0000000',
            '--- a/sg',
            '+++ /dev/null',
            '@@ -1 +0,0 @@',
            '-target',
            '\\ No newline at end of file',
            'diff --git a/sg b/sg',
            'new file mode 160000',
            'index 0000000..1111111',
            '--- /dev/null',
            '+++ b/sg',
            '@@ -0,0 +1 @@',
            `+Subproject commit ${GL1}`,
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a type-change from gitlink to symlink (D4 pin)', () => {
    describe('When renderPatch is called', () => {
      it('Then emits two blocks: deleted-file-160000 (no marker) then new-file-120000 (with no-newline marker)', () => {
        // Arrange — gitlink side has trailing LF; symlink side does not
        const file: PatchFile = {
          change: {
            type: 'type-change',
            path: 'gs' as FilePath,
            oldId: GL1,
            newId: OID_C,
            oldMode: FILE_MODE.GITLINK,
            newMode: FILE_MODE.SYMLINK,
          },
          oldContent: utf8.encode(`Subproject commit ${GL1}\n`),
          newContent: utf8.encode('target'),
        };

        // Act
        const result = renderPatch([file]);

        // Assert — D4 golden (gitlink delete has no marker; symlink add carries it)
        expect(result).toBe(
          [
            'diff --git a/gs b/gs',
            'deleted file mode 160000',
            'index 1111111..0000000',
            '--- a/gs',
            '+++ /dev/null',
            '@@ -1 +0,0 @@',
            `-Subproject commit ${GL1}`,
            'diff --git a/gs b/gs',
            'new file mode 120000',
            'index 0000000..ccccccc',
            '--- /dev/null',
            '+++ b/gs',
            '@@ -0,0 +1 @@',
            '+target',
            '\\ No newline at end of file',
            '',
          ].join('\n'),
        );
      });
    });
  });

  // ---------------------------------------------------------------------------
  // patchBinaryOverride — per-site isolated tests (mutation-resistant)
  // ---------------------------------------------------------------------------

  describe('Given textual content with patchBinaryOverride forced to "binary"', () => {
    describe('When renderPatch is called', () => {
      it.each([
        {
          build: (): PatchFile => ({
            ...modifyFile('text.txt', 'hello\n', 'world\n'),
            patchBinaryOverride: 'binary',
          }),
          expected: 'Binary files a/text.txt and b/text.txt differ',
          scenario:
            'a modify change renders the Binary files line with no @@ hunk header (site 514 + 527 forced)',
        },
        {
          build: (): PatchFile => ({
            ...addFile('new.txt', 'hello\n'),
            patchBinaryOverride: 'binary',
          }),
          expected: 'Binary files /dev/null and b/new.txt differ',
          scenario:
            'an add change renders Binary files /dev/null and b/<p> differ (site 741 forced)',
        },
        {
          build: (): PatchFile => ({
            ...deleteFile('old.txt', 'hello\n'),
            patchBinaryOverride: 'binary',
          }),
          expected: 'Binary files a/old.txt and /dev/null differ',
          scenario:
            'a delete change renders Binary files a/<p> and /dev/null differ (site 746 forced)',
        },
        {
          build: (): PatchFile => ({
            change: {
              type: 'rename',
              oldPath: 'old.txt' as FilePath,
              newPath: 'new.txt' as FilePath,
              oldId: OID_A,
              newId: OID_B,
              oldMode: FILE_MODE.REGULAR,
              newMode: FILE_MODE.REGULAR,
              similarity: { score: Math.floor(MAX_SCORE / 2), maxScore: MAX_SCORE },
            },
            oldContent: utf8.encode('hello\n'),
            newContent: utf8.encode('world\n'),
            patchBinaryOverride: 'binary',
          }),
          expected: 'Binary files a/old.txt and b/new.txt differ',
          scenario:
            'a rename with similarity < 100% renders the binary two-path body (site 643 forced)',
        },
        {
          build: (): PatchFile => ({
            change: {
              type: 'copy',
              oldPath: 'src.txt' as FilePath,
              newPath: 'dst.txt' as FilePath,
              oldId: OID_A,
              newId: OID_B,
              oldMode: FILE_MODE.REGULAR,
              newMode: FILE_MODE.REGULAR,
              similarity: { score: Math.floor(MAX_SCORE / 2), maxScore: MAX_SCORE },
            },
            oldContent: utf8.encode('hello\n'),
            newContent: utf8.encode('world\n'),
            patchBinaryOverride: 'binary',
          }),
          expected: 'Binary files a/src.txt and b/dst.txt differ',
          scenario:
            'a copy with similarity < 100% renders the binary two-path body (site 643 forced via copy path)',
        },
      ])('Then $scenario', ({ build, expected }) => {
        // Arrange
        const file = build();

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toContain(expected);
        expect(result).not.toContain('@@');
      });
    });
  });

  describe('Given a modify change with NUL-bearing content and patchBinaryOverride "text"', () => {
    describe('When renderPatch is called', () => {
      it('Then renders @@ hunk header and NUL byte survives verbatim (site 514 forced text)', () => {
        // Arrange
        const oldBytes = new Uint8Array([0x61, 0x00, 0x0a]); // a\0\n
        const newBytes = new Uint8Array([0x62, 0x00, 0x0a]); // b\0\n
        const file: PatchFile = {
          change: {
            type: 'modify',
            path: 'nul.bin' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.REGULAR,
          },
          oldContent: oldBytes,
          newContent: newBytes,
          patchBinaryOverride: 'text',
        };

        // Act
        const result = renderPatch([file]);

        // Assert — hunk exists and the NUL byte (0x00) survives verbatim
        expect(result).toContain('@@ -1 +1 @@');
        const nulIndex = [...result].findIndex((_, i) => result.charCodeAt(i) === 0x00);
        expect(nulIndex).toBeGreaterThan(-1);
      });
    });
  });

  describe('Given a NUL-bearing modify with patchBinaryOverride "text" and numstatBinaryOverride "binary"', () => {
    describe('When renderPatch is called', () => {
      it('Then only patchBinaryOverride drives the patch surface — text hunk with NUL, numstat field ignored', () => {
        // Arrange
        const oldBytes = new Uint8Array([0x61, 0x00, 0x0a]); // a\0\n
        const newBytes = new Uint8Array([0x62, 0x00, 0x0a]); // b\0\n
        const file: PatchFile = {
          change: {
            type: 'modify',
            path: 'nul.bin' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.REGULAR,
          },
          oldContent: oldBytes,
          newContent: newBytes,
          patchBinaryOverride: 'text',
          numstatBinaryOverride: 'binary',
        };

        // Act
        const result = renderPatch([file]);

        // Assert — numstatBinaryOverride 'binary' must NOT leak into the patch decision
        expect(result).toContain('@@ -1 +1 @@');
        expect(result).not.toContain('Binary files');
        const nulIndex = [...result].findIndex((_, i) => result.charCodeAt(i) === 0x00);
        expect(nulIndex).toBeGreaterThan(-1);
      });
    });
  });

  describe('Given a modify change with NUL-bearing content and patchBinaryOverride undefined', () => {
    describe('When renderPatch is called', () => {
      it('Then falls back to isBinary sniff and renders Binary files (regression)', () => {
        // Arrange
        const oldBytes = new Uint8Array([0x61, 0x00, 0x0a]);
        const newBytes = new Uint8Array([0x62, 0x00, 0x0a]);
        const file: PatchFile = {
          change: {
            type: 'modify',
            path: 'nul.bin' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.REGULAR,
          },
          oldContent: oldBytes,
          newContent: newBytes,
        };

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toContain('Binary files a/nul.bin and b/nul.bin differ');
        expect(result).not.toContain('@@');
      });
    });
  });

  describe('Given a type-change with textual content and patchBinaryOverride "binary"', () => {
    describe('When renderPatch is called', () => {
      it('Then both the delete and add blocks render as binary (sites 608 + 611 forced)', () => {
        // Arrange
        const file: PatchFile = {
          ...typeChangeFile('kind.txt', 'hello\n', 'target'),
          patchBinaryOverride: 'binary',
        };

        // Act
        const result = renderPatch([file]);

        // Assert — two binary-files lines (one for the delete block, one for the add block)
        const matches = result.match(/Binary files .* differ/g);
        expect(matches).toHaveLength(2);
        expect(result).not.toContain('@@');
      });
    });
  });

  describe('Given a broken-modify change with textual content and patchBinaryOverride "binary"', () => {
    describe('When renderPatch is called', () => {
      it('Then renders Binary files after dissimilarity index line (site 553 forced)', () => {
        // Arrange
        const BROKEN_SCORE = Math.floor(MAX_SCORE / 2);
        const file: PatchFile = {
          change: {
            type: 'modify',
            path: 'broken.txt' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.REGULAR,
            broken: { score: BROKEN_SCORE, maxScore: MAX_SCORE },
          },
          oldContent: utf8.encode('hello\n'),
          newContent: utf8.encode('world\n'),
          patchBinaryOverride: 'binary',
        };

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toContain('dissimilarity index');
        expect(result).toContain('Binary files a/broken.txt and b/broken.txt differ');
        expect(result).not.toContain('@@');
      });
    });
  });

  // ---------------------------------------------------------------------------
  // rejectUnsafePathChars — per-label-site message pins (mutation-resistant:
  // each site's label is asserted byte-exact so an emptied label is caught).
  // ---------------------------------------------------------------------------

  describe('Given an input whose rejection carries a specific error reason', () => {
    describe('When renderPatch is called', () => {
      it.each([
        {
          build: (): PatchFile => addFile('ok.txt', 'hi\n'),
          options: { pathPrefix: { old: 'a/\n', new: 'b/' } } satisfies PatchOptions,
          expectedReason: 'pathPrefix.old contains control character (code 10) at index 2',
          scenario: 'the error reason names the pathPrefix.old label, code, and index',
        },
        {
          build: (): PatchFile => addFile('ok.txt', 'hi\n'),
          options: { pathPrefix: { old: 'a/', new: 'b/\r' } } satisfies PatchOptions,
          expectedReason: 'pathPrefix.new contains control character (code 13) at index 2',
          scenario: 'the error reason names the pathPrefix.new label, code, and index',
        },
        {
          build: (): PatchFile => addFile('ok.txt', 'hi\n'),
          options: { pathPrefix: { old: 'a/', new: 'b\x00' } } satisfies PatchOptions,
          expectedReason: 'pathPrefix.new contains control character (code 0) at index 1',
          scenario: 'the error reason names a NUL in a path prefix',
        },
        {
          build: (): PatchFile => modifyFile('foo.txt', 'a\n', 'b\n'),
          options: { contextLines: -1 } satisfies PatchOptions,
          expectedReason: 'contextLines must be a non-negative integer; got -1',
          scenario:
            'the error reason states the exact non-negative-integer requirement and the offending value',
        },
      ])('Then $scenario', ({ build, options, expectedReason }) => {
        // Arrange
        const file = build();

        // Act
        let caught: unknown;
        try {
          renderPatch([file], options);
        } catch (err) {
          caught = err;
        }

        // Assert
        expect((caught as { data?: { reason?: string } } | undefined)?.data?.reason).toBe(
          expectedReason,
        );
      });
    });
  });

  describe('Given a path that would break the diff grammar if written as it is', () => {
    const NAMING = /^(diff --git|---|\+\+\+|rename|copy) /;
    const copyFile = (oldPath: string, newPath: string): PatchFile => ({
      change: {
        type: 'copy',
        oldPath: oldPath as FilePath,
        newPath: newPath as FilePath,
        oldId: OID_A,
        newId: OID_A,
        oldMode: FILE_MODE.REGULAR,
        newMode: FILE_MODE.REGULAR,
        similarity: { score: MAX_SCORE, maxScore: MAX_SCORE },
      },
    });

    describe.each([
      {
        label: 'an add of a name with a newline that forges an index line',
        file: addFile('evil\nindex 0000000..deadbeef', 'hi\n'),
        lines: [
          'diff --git "a/evil\\nindex 0000000..deadbeef" "b/evil\\nindex 0000000..deadbeef"',
          '--- /dev/null',
          '+++ "b/evil\\nindex 0000000..deadbeef"\t',
        ],
      },
      {
        label: 'an add of a name with a NUL',
        file: addFile('evil\x00path', 'hi\n'),
        lines: [
          'diff --git "a/evil\\000path" "b/evil\\000path"',
          '--- /dev/null',
          '+++ "b/evil\\000path"',
        ],
      },
      {
        label: 'a delete of a name with a newline',
        file: deleteFile('bad\nname', 'x\n'),
        lines: ['diff --git "a/bad\\nname" "b/bad\\nname"', '--- "a/bad\\nname"', '+++ /dev/null'],
      },
      {
        label: 'a modify of a name with a newline',
        file: modifyFile('fo\no.txt', 'a\n', 'b\n'),
        lines: [
          'diff --git "a/fo\\no.txt" "b/fo\\no.txt"',
          '--- "a/fo\\no.txt"',
          '+++ "b/fo\\no.txt"',
        ],
      },
      {
        label: 'a rename from a name with a NUL to one with a carriage return',
        file: renameFile('orig\x00', 'de\rst'),
        lines: [
          'diff --git "a/orig\\000" "b/de\\rst"',
          'rename from "orig\\000"',
          'rename to "de\\rst"',
        ],
      },
      {
        label: 'a copy from a name with a newline',
        file: copyFile('evil\nsrc', 'dest.txt'),
        lines: [
          'diff --git "a/evil\\nsrc" b/dest.txt',
          'copy from "evil\\nsrc"',
          'copy to dest.txt',
        ],
      },
    ])('When renderPatch renders $label', ({ file, lines }) => {
      it('Then each line naming a file spells it quoted', () => {
        // Arrange
        const sut = renderPatch;

        // Act
        const result = sut([file]);

        // Assert
        expect(result.split('\n').filter((line) => NAMING.test(line))).toEqual(lines);
      });
    });
  });

  describe('Given a name holding a space', () => {
    describe('When renderPatch is called', () => {
      it('Then each name line ends with a tab', () => {
        // Arrange
        const sut = renderPatch;

        // Act
        const result = sut([modifyFile('a b', 'one\n', 'two\n')]);

        // Assert
        expect(result).toContain('\n--- a/a b\t\n+++ b/a b\t\n');
      });
    });
  });

  describe('Given a path prefix holding a space', () => {
    describe('When renderPatch is called', () => {
      it('Then only the name line carrying that prefix ends with a tab', () => {
        // Arrange
        const sut = renderPatch;

        // Act
        const result = sut([modifyFile('f', 'one\n', 'two\n')], {
          pathPrefix: { old: 'x y/', new: 'z/' },
        });

        // Assert
        expect(result).toContain('\n--- x y/f\t\n+++ z/f\n');
      });
    });
  });

  describe('Given content starting with a byte order mark', () => {
    describe('When renderPatch is called', () => {
      it('Then the added line keeps the mark', () => {
        // Arrange
        const file: PatchFile = {
          change: {
            type: 'add',
            newPath: 'bom.txt' as FilePath,
            newId: OID_A,
            newMode: FILE_MODE.REGULAR,
          },
          newContent: new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69, 0x0a]),
        };

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result.split('\n')).toContain('+\ufeffhi');
      });
    });
  });

  describe('Given content containing an invalid UTF-8 byte sequence', () => {
    describe('When renderPatch is called', () => {
      it('Then the invalid byte is kept as its lone surrogate rather than replaced or thrown on', () => {
        // Arrange — 0xa0 is a lone continuation byte, invalid as a UTF-8 lead byte;
        // a replacing decoder would make it equal to every other invalid byte.
        const invalidUtf8 = new Uint8Array([0x68, 0x69, 0xa0, 0x0a]); // "hi" + invalid byte + LF
        const file: PatchFile = {
          change: {
            type: 'add',
            newPath: 'invalid.txt' as FilePath,
            newId: OID_A,
            newMode: FILE_MODE.REGULAR,
          },
          newContent: invalidUtf8,
        };

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/invalid.txt b/invalid.txt',
            'new file mode 100644',
            'index 0000000..aaaaaaa',
            '--- /dev/null',
            '+++ b/invalid.txt',
            '@@ -0,0 +1 @@',
            '+hi\udca0',
            '',
          ].join('\n'),
        );
      });
    });
  });

  // ---------------------------------------------------------------------------
  // trailingNoNewline EOF-boundary pins (mutation-resistant: each hunk carries
  // an early context line that must NOT get the no-newline marker, isolating
  // the per-edit oldTotal-1/newTotal-1 check from a hunk-wide constant).
  // ---------------------------------------------------------------------------

  describe('Given a changed last line at the true old-side EOF within a multi-line hunk', () => {
    describe('When renderPatch is called with default contextLines', () => {
      it('Then only the last old/new line carries the no-newline marker, not the leading context', () => {
        // Arrange — old/new both lack a trailing LF on their shared last line;
        // only that last line's content differs (e -> E), so the context lines
        // b, c, d must NOT carry the marker even though the hunk's span reaches
        // the file's true end.
        const file = modifyFile('foo.txt', 'a\nb\nc\nd\ne', 'a\nb\nc\nd\nE');

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/foo.txt b/foo.txt',
            'index aaaaaaa..bbbbbbb 100644',
            '--- a/foo.txt',
            '+++ b/foo.txt',
            '@@ -2,4 +2,4 @@ a',
            ' b',
            ' c',
            ' d',
            '-e',
            '\\ No newline at end of file',
            '+E',
            '\\ No newline at end of file',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a hunk whose old-side span does not reach the true EOF', () => {
    describe('When renderPatch is called on a change near the start of a longer file', () => {
      it('Then no no-newline marker appears on the trailing context line', () => {
        // Arrange — old/new share 8 lines and the true last line lacks a
        // trailing LF, but the sole change is at line 1: with default
        // contextLines the shown hunk never reaches the true last line, so no
        // marker should appear anywhere in the hunk.
        const file = modifyFile('foo.txt', 'a\nb\nc\nd\ne\nf\ng\nh', 'A\nb\nc\nd\ne\nf\ng\nh');

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/foo.txt b/foo.txt',
            'index aaaaaaa..bbbbbbb 100644',
            '--- a/foo.txt',
            '+++ b/foo.txt',
            '@@ -1,4 +1,4 @@',
            '-a',
            '+A',
            ' b',
            ' c',
            ' d',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a pure insertion of the true new-side last line', () => {
    describe('When renderPatch is called', () => {
      it('Then only the inserted last line carries the no-newline marker, not the leading context', () => {
        // Arrange — old ends with a trailing LF; new appends one more line
        // "NEW" with no trailing LF. Context lines c, d, e must NOT carry the
        // marker even though the hunk's span reaches the file's true end.
        const file = modifyFile('foo.txt', 'a\nb\nc\nd\ne\n', 'a\nb\nc\nd\ne\nNEW');

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/foo.txt b/foo.txt',
            'index aaaaaaa..bbbbbbb 100644',
            '--- a/foo.txt',
            '+++ b/foo.txt',
            '@@ -3,3 +3,4 @@ b',
            ' c',
            ' d',
            ' e',
            '+NEW',
            '\\ No newline at end of file',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a hunk whose new-side span does not reach the true EOF', () => {
    describe('When renderPatch is called on a change near the start of a longer file', () => {
      it('Then no no-newline marker appears on the trailing context line', () => {
        // Arrange — old/new share 12 lines; the true last line "l" lacks a
        // trailing LF on both sides (it matches as context, far outside the
        // shown hunk). The sole change is at line 2, so with default
        // contextLines the shown hunk never reaches the true last line.
        const file = modifyFile(
          'foo.txt',
          'a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl',
          'a\nB\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl',
        );

        // Act
        const result = renderPatch([file]);

        // Assert
        expect(result).toBe(
          [
            'diff --git a/foo.txt b/foo.txt',
            'index aaaaaaa..bbbbbbb 100644',
            '--- a/foo.txt',
            '+++ b/foo.txt',
            '@@ -1,5 +1,5 @@',
            ' a',
            '-b',
            '+B',
            ' c',
            ' d',
            ' e',
            '',
          ].join('\n'),
        );
      });
    });
  });

  // ---------------------------------------------------------------------------
  // C4 — once a final-line pair can be common with differing termination
  // (whitespace.ts's terminator-strip), the no-newline marker must follow
  // git's postimage-only rule, not the pre-fix OR of both sides.
  // ---------------------------------------------------------------------------

  describe('Given a context edit at EOF whose postimage gained the trailing newline (C4, ctx-gain)', () => {
    describe('When renderPatch is called with mode:all', () => {
      it("Then emits no no-newline marker (git's rule reads the postimage only)", () => {
        // Arrange — "b" (old, unterminated) and "b\n" (new, terminated) are equal
        // under mode:all once the terminator is whitespace, so they render as one
        // context line from the (terminated) postimage; line 1 is a real change.
        const file = modifyFile('f.txt', 'a\nb', 'A\nb\n');

        // Act
        const result = renderPatch([file], { lineKey: { mode: 'all', ignoreCrAtEol: false } });

        // Assert
        expect(result).toBe(
          [
            'diff --git a/f.txt b/f.txt',
            'index aaaaaaa..bbbbbbb 100644',
            '--- a/f.txt',
            '+++ b/f.txt',
            '@@ -1,2 +1,2 @@',
            '-a',
            '+A',
            ' b',
            '',
          ].join('\n'),
        );
      });
    });
  });

  describe('Given a context edit at EOF whose postimage lost the trailing newline (C4, ctx-loss)', () => {
    describe('When renderPatch is called with mode:all', () => {
      it('Then emits the no-newline marker (the postimage is unterminated)', () => {
        // Arrange — "b\n" (old, terminated) and "b" (new, unterminated) are equal
        // under mode:all; the postimage's own termination alone decides the marker.
        const file = modifyFile('f.txt', 'a\nb\n', 'A\nb');

        // Act
        const result = renderPatch([file], { lineKey: { mode: 'all', ignoreCrAtEol: false } });

        // Assert
        expect(result).toBe(
          [
            'diff --git a/f.txt b/f.txt',
            'index aaaaaaa..bbbbbbb 100644',
            '--- a/f.txt',
            '+++ b/f.txt',
            '@@ -1,2 +1,2 @@',
            '-a',
            '+A',
            ' b',
            '\\ No newline at end of file',
            '',
          ].join('\n'),
        );
      });
    });
  });

  // ---------------------------------------------------------------------------
  // The internal entry: every id of an `index` line, the zero id included, is
  // abbreviated by the caller, one id at a time.
  // ---------------------------------------------------------------------------

  describe('Given an abbreviation whose length differs per id', () => {
    const LENGTHS: Readonly<Record<string, number>> = { a: 5, b: 9, '0': 11 };
    const uneven = (id: string): string => id.slice(0, LENGTHS[id.charAt(0)]);
    const OLD = 'a'.repeat(5);
    const NEW = 'b'.repeat(9);
    const ZERO = '0'.repeat(11);
    const binaryText = '\u0000\u0001';
    const modify = modifyFile('f', 'one\n', 'two\n');
    const modifyChange = modify.change as ModifyChange;

    const rows: ReadonlyArray<{
      readonly label: string;
      readonly file: PatchFile;
      readonly lines: ReadonlyArray<string>;
    }> = [
      { label: 'a modify', file: modify, lines: [`index ${OLD}..${NEW} 100644`] },
      {
        label: 'a mode and content change',
        file: { ...modify, change: { ...modifyChange, newMode: FILE_MODE.EXECUTABLE } },
        lines: [`index ${OLD}..${NEW}`],
      },
      { label: 'an add', file: addFile('f', 'one\n', OID_B), lines: [`index ${ZERO}..${NEW}`] },
      { label: 'a delete', file: deleteFile('f', 'one\n'), lines: [`index ${OLD}..${ZERO}`] },
      {
        label: 'a binary add',
        file: addFile('f', binaryText, OID_B),
        lines: [`index ${ZERO}..${NEW}`],
      },
      {
        label: 'a binary delete',
        file: deleteFile('f', binaryText),
        lines: [`index ${OLD}..${ZERO}`],
      },
      {
        label: 'a type change',
        file: typeChangeFile('f', 'one\n', 'two'),
        lines: [`index ${OLD}..${ZERO}`, `index ${ZERO}..${NEW}`],
      },
      {
        label: 'a rename with an edit',
        file: {
          ...modify,
          change: {
            type: 'rename',
            oldPath: 'f' as FilePath,
            newPath: 'g' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.REGULAR,
            similarity: { score: MAX_SCORE - 1, maxScore: MAX_SCORE },
          },
        },
        lines: [`index ${OLD}..${NEW} 100644`],
      },
      {
        label: 'a broken modify',
        file: {
          ...modify,
          change: { ...modifyChange, broken: { score: MAX_SCORE - 1, maxScore: MAX_SCORE } },
        },
        lines: [`index ${OLD}..${NEW} 100644`],
      },
    ];

    describe.each(rows)('When renderPatchAbbreviated renders $label', ({ file, lines }) => {
      it('Then each id on the index line has the length the caller gave it', () => {
        // Arrange
        const sut = renderPatchAbbreviated;

        // Act
        const result = sut([file], {
          abbreviate: uneven,
          highBytes: 'escape',
          suppressBlankEmpty: false,
          indentHeuristic: true,
        });

        // Assert
        expect(result.text.split('\n').filter((line) => line.startsWith('index '))).toEqual(lines);
      });
    });
  });

  describe('Given names git writes quoted or followed by a tab', () => {
    const whole = (id: string): string => id;
    const NAMING = /^(diff --git|---|\+\+\+|Binary files|rename|copy) /;
    const binaryText = '\u0000\u0001';
    const twoPath = (type: 'rename' | 'copy', oldPath: string, newPath: string): PatchFile => ({
      change: {
        type,
        oldPath: oldPath as FilePath,
        newPath: newPath as FilePath,
        oldId: OID_A,
        newId: OID_B,
        oldMode: FILE_MODE.REGULAR,
        newMode: FILE_MODE.REGULAR,
        similarity: { score: MAX_SCORE - 1, maxScore: MAX_SCORE },
      },
      oldContent: utf8.encode('one\n'),
      newContent: utf8.encode('two\n'),
    });

    const rows: ReadonlyArray<{
      readonly label: string;
      readonly file: PatchFile;
      readonly lines: ReadonlyArray<string>;
    }> = [
      {
        label: 'a modify of a name with a space',
        file: modifyFile('a b', 'one\n', 'two\n'),
        lines: ['diff --git a/a b b/a b', '--- a/a b\t', '+++ b/a b\t'],
      },
      {
        label: 'a modify of a name with a high byte and a space',
        file: modifyFile('é b', 'one\n', 'two\n'),
        lines: [
          'diff --git "a/\\303\\251 b" "b/\\303\\251 b"',
          '--- "a/\\303\\251 b"\t',
          '+++ "b/\\303\\251 b"\t',
        ],
      },
      {
        label: 'a modify of a name with a high byte and no space',
        file: modifyFile('é', 'one\n', 'two\n'),
        lines: [
          'diff --git "a/\\303\\251" "b/\\303\\251"',
          '--- "a/\\303\\251"',
          '+++ "b/\\303\\251"',
        ],
      },
      {
        label: 'a modify of a binary file',
        file: modifyFile('bin é b', binaryText, `${binaryText}x`),
        lines: [
          'diff --git "a/bin \\303\\251 b" "b/bin \\303\\251 b"',
          'Binary files "a/bin \\303\\251 b" and "b/bin \\303\\251 b" differ',
        ],
      },
      {
        label: 'an add',
        file: addFile('é b', 'one\n'),
        lines: [
          'diff --git "a/\\303\\251 b" "b/\\303\\251 b"',
          '--- /dev/null',
          '+++ "b/\\303\\251 b"\t',
        ],
      },
      {
        label: 'a delete',
        file: deleteFile('é b', 'one\n'),
        lines: [
          'diff --git "a/\\303\\251 b" "b/\\303\\251 b"',
          '--- "a/\\303\\251 b"\t',
          '+++ /dev/null',
        ],
      },
      {
        label: 'a binary add',
        file: addFile('a b', binaryText),
        lines: ['diff --git a/a b b/a b', 'Binary files /dev/null and b/a b differ'],
      },
      {
        label: 'a binary delete',
        file: deleteFile('é', binaryText),
        lines: [
          'diff --git "a/\\303\\251" "b/\\303\\251"',
          'Binary files "a/\\303\\251" and /dev/null differ',
        ],
      },
      {
        label: 'a rename',
        file: twoPath('rename', 'mv é', 'to\n'),
        lines: [
          'diff --git "a/mv \\303\\251" "b/to\\n"',
          'rename from "mv \\303\\251"',
          'rename to "to\\n"',
          '--- "a/mv \\303\\251"\t',
          '+++ "b/to\\n"',
        ],
      },
      {
        label: 'a copy',
        file: twoPath('copy', 'é', 'c d'),
        lines: [
          'diff --git "a/\\303\\251" b/c d',
          'copy from "\\303\\251"',
          'copy to c d',
          '--- "a/\\303\\251"',
          '+++ b/c d\t',
        ],
      },
    ];

    describe.each(rows)('When renderPatchAbbreviated renders $label', ({ file, lines }) => {
      it('Then each line naming a file spells it as git does', () => {
        // Arrange
        const sut = renderPatchAbbreviated;

        // Act
        const result = sut([file], {
          abbreviate: whole,
          highBytes: 'escape',
          suppressBlankEmpty: false,
          indentHeuristic: true,
        });

        // Assert
        expect(result.text.split('\n').filter((line) => NAMING.test(line))).toEqual(lines);
      });
    });
  });

  describe('Given high bytes to keep, in a name that holds a high byte', () => {
    const whole = (id: string): string => id;
    const rows = [
      { label: 'alone', path: 'é', line: '+++ b/é' },
      { label: 'beside a tab', path: 'é\tb', line: '+++ "b/é\\tb"' },
    ];

    describe.each(rows)('When renderPatchAbbreviated renders it $label', ({ path, line }) => {
      it('Then it is written raw, quoted only for what else it holds', () => {
        // Arrange
        const sut = renderPatchAbbreviated;

        // Act
        const result = sut([addFile(path, 'one\n')], {
          abbreviate: whole,
          highBytes: 'keep',
          suppressBlankEmpty: false,
          indentHeuristic: true,
        });

        // Assert
        expect(result.text.split('\n')).toContain(line);
      });
    });
  });

  // ---------------------------------------------------------------------------
  // The length refusal, driven through the direct-bound seam: the running count
  // is only ever read by the refusal, so at the engine's real ceiling neither
  // the count nor the guard is reachable from a test.
  // ---------------------------------------------------------------------------

  describe('Given a bound one character below what the files render to', () => {
    describe('When renderPatchWithBound is called', () => {
      it('Then it refuses with INVALID_DIFF_INPUT naming the count and the bound', () => {
        // Arrange — the running count crosses the bound on the patch's last line.
        const files = [modifyFile('f.txt', 'one\ntwo\n', 'one\nTWO\n')];
        const full = renderPatch(files);
        const maxChars = full.length - 1;
        const sut = renderPatchWithBound;

        // Act + Assert
        try {
          sut(files, undefined, maxChars);
          expect.unreachable();
        } catch (error) {
          expect(error).toBeInstanceOf(TsgitError);
          const data = (error as TsgitError).data;
          expect(data.code).toBe('INVALID_DIFF_INPUT');
          if (data.code === 'INVALID_DIFF_INPUT') {
            expect(data.reason).toBe(
              `rendered patch is ${full.length} characters; the maximum is ${maxChars}`,
            );
          }
        }
      });
    });
  });

  describe('Given a bound exactly equal to what the files render to', () => {
    describe('When renderPatchWithBound is called', () => {
      it('Then it renders the whole patch — the count is the joined length, exactly', () => {
        // Arrange
        const files = [modifyFile('f.txt', 'one\ntwo\n', 'one\nTWO\n')];
        const full = renderPatch(files);
        const sut = renderPatchWithBound;

        // Act
        const result = sut(files, undefined, full.length);

        // Assert
        expect(result).toBe(full);
      });
    });
  });

  describe('Given two hunks under one function line', () => {
    describe('When renderPatch is called and the second hunk finds no function line of its own', () => {
      it('Then the second header keeps the heading of the first', () => {
        // Arrange
        const tail = '2\n3\n4\n5\n6\n7\n8\n9\n';
        const file = modifyFile(
          'f',
          `int f(void)\n1\n${tail}10\n`,
          `int f(void)\nONE\n${tail}TEN\n`,
        );
        const sut = renderPatch;

        // Act
        const result = sut([file]);

        // Assert
        expect(result.split('\n').filter((line) => line.startsWith('@@'))).toEqual([
          '@@ -1,5 +1,5 @@',
          '@@ -8,4 +8,4 @@ int f(void)',
        ]);
      });
    });
  });

  describe('Given a rename with an edit below a function line', () => {
    describe('When renderPatch is called', () => {
      it('Then the hunk header names the function', () => {
        // Arrange
        const file: PatchFile = {
          change: {
            type: 'rename',
            oldPath: 'old.c' as FilePath,
            newPath: 'new.c' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: FILE_MODE.REGULAR,
            newMode: FILE_MODE.REGULAR,
            similarity: { score: 52200, maxScore: MAX_SCORE },
          },
          oldContent: utf8.encode('int main(void)\n1\n2\n3\n4\n5\n'),
          newContent: utf8.encode('int main(void)\n1\n2\n3\n4\nFIVE\n'),
        };
        const sut = renderPatch;

        // Act
        const result = sut([file]);

        // Assert
        expect(result.split('\n')).toContain('@@ -3,4 +3,4 @@ int main(void)');
      });
    });
  });

  describe('Given a verdict per side, decided by the caller', () => {
    const NUL_TEXT = '\u0000\n';
    const whole = (id: string): string => id;
    const render = (file: DrivenPatchFile): string =>
      renderPatchAbbreviated([file], {
        abbreviate: whole,
        highBytes: 'escape',
        suppressBlankEmpty: false,
        indentHeuristic: true,
      }).text;
    const renamed: PatchFile = {
      change: {
        type: 'rename',
        oldPath: 'f' as FilePath,
        newPath: 'g' as FilePath,
        oldId: OID_A,
        newId: OID_B,
        oldMode: FILE_MODE.REGULAR,
        newMode: FILE_MODE.REGULAR,
        similarity: { score: MAX_SCORE / 2, maxScore: MAX_SCORE },
      },
      oldContent: utf8.encode('one\n'),
      newContent: utf8.encode('two\n'),
    };

    const BINARY_SIDES: ReadonlyArray<{ label: string; file: DrivenPatchFile; binary: string }> = [
      {
        label: 'a modify whose old side is binary',
        file: { ...modifyFile('f', 'one\n', 'two\n'), oldKind: 'binary' },
        binary: 'Binary files a/f and b/f differ\n',
      },
      {
        label: 'a modify whose new side is binary',
        file: { ...modifyFile('f', 'one\n', 'two\n'), newKind: 'binary' },
        binary: 'Binary files a/f and b/f differ\n',
      },
      {
        label: 'an add whose side is binary',
        file: { ...addFile('f', 'one\n'), newKind: 'binary' },
        binary: 'Binary files /dev/null and b/f differ\n',
      },
      {
        label: 'a delete whose side is binary',
        file: { ...deleteFile('f', 'one\n'), oldKind: 'binary' },
        binary: 'Binary files a/f and /dev/null differ\n',
      },
      {
        label: 'a text add whose missing side is binary',
        file: { ...addFile('f', 'one\n'), newKind: 'text', absentKind: 'binary' },
        binary: 'Binary files /dev/null and b/f differ\n',
      },
      {
        label: 'a text delete whose missing side is binary',
        file: { ...deleteFile('f', 'one\n'), oldKind: 'text', absentKind: 'binary' },
        binary: 'Binary files a/f and /dev/null differ\n',
      },
      {
        label: 'a rename whose old side is binary',
        file: { ...renamed, oldKind: 'binary' },
        binary: 'Binary files a/f and b/g differ\n',
      },
    ];

    describe.each(BINARY_SIDES)(
      'When renderPatchAbbreviated renders $label',
      ({ file, binary }) => {
        it('Then it prints the binary line and no hunk', () => {
          // Arrange
          const sut = render;

          // Act
          const result = sut(file);

          // Assert
          expect(result).toContain(binary);
          expect(result).not.toContain('@@');
        });
      },
    );

    describe('When both sides are said to be text over NUL bytes and a binary override', () => {
      it('Then the side verdicts win and it prints the hunk', () => {
        // Arrange
        const file: DrivenPatchFile = {
          ...modifyFile('f', NUL_TEXT, `a${NUL_TEXT}`),
          patchBinaryOverride: 'binary',
          oldKind: 'text',
          newKind: 'text',
        };
        const sut = render;

        // Act
        const result = sut(file);

        // Assert
        expect(result).toContain('@@ -1 +1 @@\n-\u0000\n+a\u0000\n');
      });
    });

    const EMPTY_SIDES: ReadonlyArray<{ label: string; file: DrivenPatchFile; header: string }> = [
      {
        label: 'an empty add',
        file: { ...addFile('f', ''), newKind: 'binary', absentKind: 'binary' },
        header: 'new file mode 100644',
      },
      {
        label: 'an empty delete',
        file: { ...deleteFile('f', ''), oldKind: 'binary', absentKind: 'binary' },
        header: 'deleted file mode 100644',
      },
    ];

    describe.each(EMPTY_SIDES)(
      'When renderPatchAbbreviated renders $label said to be binary',
      ({ file, header }) => {
        it('Then it stops at the index line', () => {
          // Arrange
          const sut = render;

          // Act
          const result = sut(file);

          // Assert
          expect(result.split('\n')).toEqual([
            'diff --git a/f b/f',
            header,
            expect.stringMatching(/^index /),
            '',
          ]);
        });
      },
    );

    const TYPE_CHANGES: ReadonlyArray<{
      label: string;
      file: DrivenPatchFile;
      blocks: ReadonlyArray<boolean>;
    }> = [
      {
        label: 'whose old side is binary',
        file: { ...typeChangeFile('f', 'one\n', 'two'), oldKind: 'binary' },
        blocks: [true, false],
      },
      {
        label: 'whose new side is binary',
        file: { ...typeChangeFile('f', 'one\n', 'two'), newKind: 'binary' },
        blocks: [false, true],
      },
      {
        label: 'whose missing sides are binary',
        file: { ...typeChangeFile('f', 'one\n', 'two'), absentKind: 'binary' },
        blocks: [true, true],
      },
    ];

    describe.each(TYPE_CHANGES)(
      'When renderPatchAbbreviated renders a type change $label',
      ({ file, blocks }) => {
        it('Then each block is judged by its own sides', () => {
          // Arrange
          const sut = render;

          // Act
          const result = sut(file);

          // Assert
          const binary = result.split('diff --git ').slice(1);
          expect(binary.map((block) => block.includes('Binary files '))).toEqual(blocks);
        });
      },
    );
  });
});

describe("patch-serializer headings by a driver's patterns", () => {
  const whole = (id: string): string => id;
  const render = (files: ReadonlyArray<DrivenPatchFile>): ReadonlyArray<string> =>
    renderPatchAbbreviated(files, {
      abbreviate: whole,
      highBytes: 'escape',
      suppressBlankEmpty: false,
      indentHeuristic: true,
    })
      .text.split('\n')
      .filter((line) => line.startsWith('@@'));
  const oldText = 'int main\n  def f\n1\n2\n3\n4\n';
  const newText = 'int main\n  def f\n1\n2\n3\nfour\n';
  const heading = { patterns: '^ +(def .*)', dialect: 'extended' } as const;
  const renamed: PatchFile = {
    change: {
      type: 'rename',
      oldPath: 'f' as FilePath,
      newPath: 'g' as FilePath,
      oldId: OID_A,
      newId: OID_B,
      oldMode: FILE_MODE.REGULAR,
      newMode: FILE_MODE.REGULAR,
      similarity: { score: MAX_SCORE / 2, maxScore: MAX_SCORE },
    },
    oldContent: utf8.encode(oldText),
    newContent: utf8.encode(newText),
  };

  describe('Given a file with heading patterns', () => {
    describe('When it is rendered', () => {
      it.each<{ label: string; file: DrivenPatchFile }>([
        { label: 'modify', file: modifyFile('f', oldText, newText) },
        { label: 'rename', file: renamed },
      ])('Then the hunk of a $label names the line they match', ({ file }) => {
        // Arrange
        const sut = render;

        // Act
        const result = sut([{ ...file, heading }]);

        // Assert
        expect(result).toEqual(['@@ -3,4 +3,4 @@ def f']);
      });
    });
  });

  describe('Given a file without heading patterns beside one with them', () => {
    describe('When both are rendered', () => {
      it('Then each takes its own rule', () => {
        // Arrange
        const driven = { ...modifyFile('a', oldText, newText), heading };
        const plain = modifyFile('b', oldText, newText);
        const sut = render;

        // Act
        const result = sut([driven, plain, driven]);

        // Assert
        expect(result).toEqual([
          '@@ -3,4 +3,4 @@ def f',
          '@@ -3,4 +3,4 @@ int main',
          '@@ -3,4 +3,4 @@ def f',
        ]);
      });
    });
  });

  describe('Given one pattern text read in each dialect', () => {
    describe('When both files are rendered together', () => {
      it('Then each is compiled in its own dialect', () => {
        // Arrange
        const extended = { ...modifyFile('a', oldText, newText), heading };
        const basic = {
          ...modifyFile('b', oldText, newText),
          heading: { ...heading, dialect: 'basic' } as const,
        };
        const sut = render;

        // Act
        const result = sut([extended, basic]);

        // Assert
        expect(result).toEqual(['@@ -3,4 +3,4 @@ def f', '@@ -3,4 +3,4 @@']);
      });
    });
  });
});

describe('patch-serializer refusal of a heading pattern git cannot compile', () => {
  const whole = (id: string): string => id;
  const zero = '0'.repeat(40);
  const style = {
    abbreviate: whole,
    highBytes: 'escape',
    suppressBlankEmpty: false,
    indentHeuristic: true,
  } as const;
  const invalid = { patterns: '(', dialect: 'extended' } as const;
  const refusalData = {
    code: 'INVALID_HUNK_HEADING_PATTERN',
    pattern: '(',
    reason: 'syntax',
  };
  const first = modifyFile('a', '1\n', '2\n');
  const last = modifyFile('z', '1\n', '2\n');
  const firstBlock = [
    'diff --git a/a b/a',
    `index ${OID_A}..${OID_B} 100644`,
    '--- a/a',
    '+++ b/a',
    '@@ -1 +1 @@',
    '-1',
    '+2',
  ];
  const textOf = (lines: ReadonlyArray<string>): string => `${lines.join('\n')}\n`;

  const modify = modifyFile('f', '1\n', '2\n');
  const modifyChange = modify.change as ModifyChange;
  const reMode = ['old mode 100644', 'new mode 100755'];
  const modeChanged = { ...modifyChange, newMode: FILE_MODE.EXECUTABLE };
  const half = { score: MAX_SCORE / 2, maxScore: MAX_SCORE };
  const exact = { score: MAX_SCORE, maxScore: MAX_SCORE };
  const renamed = (score: typeof half): PatchFile => ({
    ...modify,
    change: {
      type: 'rename',
      oldPath: 'f' as FilePath,
      newPath: 'g' as FilePath,
      oldId: OID_A,
      newId: OID_B,
      oldMode: FILE_MODE.REGULAR,
      newMode: FILE_MODE.REGULAR,
      similarity: score,
    },
  });
  const renameHeader = (percent: number): ReadonlyArray<string> => [
    'diff --git a/f b/g',
    `similarity index ${percent}%`,
    'rename from f',
    'rename to g',
  ];
  const header = 'diff --git a/f b/f';
  const addHeader = [header, 'new file mode 100644', `index ${zero}..${OID_A}`];
  const deleteHeader = [header, 'deleted file mode 100644', `index ${OID_A}..${zero}`];
  const typeChange = typeChangeFile('f', 'one\n', 'two\n');

  describe('Given a file whose pattern is refused, between two others', () => {
    describe.each([
      { label: 'a modify', file: { ...modify, heading: invalid }, kept: [] },
      {
        label: 'a mode and content change',
        file: { ...modify, change: modeChanged, heading: invalid },
        kept: [header, ...reMode, `index ${OID_A}..${OID_B}`],
      },
      {
        label: 'a mode-only change',
        file: { ...modify, change: { ...modeChanged, newId: OID_A }, heading: invalid },
        kept: [header, ...reMode],
      },
      { label: 'an add', file: { ...addFile('f', 'one\n'), heading: invalid }, kept: addHeader },
      { label: 'an empty add', file: { ...addFile('f', ''), heading: invalid }, kept: addHeader },
      {
        label: 'a delete',
        file: { ...deleteFile('f', 'one\n'), heading: invalid },
        kept: deleteHeader,
      },
      {
        label: 'an empty delete',
        file: { ...deleteFile('f', ''), heading: invalid },
        kept: deleteHeader,
      },
      {
        label: 'a rename with an edit',
        file: { ...renamed(half), heading: invalid },
        kept: [...renameHeader(50), `index ${OID_A}..${OID_B} 100644`],
      },
      {
        label: 'an exact rename',
        file: { ...renamed(exact), heading: invalid },
        kept: renameHeader(100),
      },
      {
        label: 'a broken modify',
        file: { ...modify, change: { ...modifyChange, broken: half }, heading: invalid },
        kept: [header, 'dissimilarity index 50%', `index ${OID_A}..${OID_B} 100644`],
      },
      {
        label: 'the delete half of a type change',
        file: { ...typeChange, heading: invalid },
        kept: [header, 'deleted file mode 100644', `index ${OID_A}..${zero}`],
      },
      {
        label: 'the add half of a type change',
        file: { ...typeChange, addedHeading: invalid },
        kept: [
          ...deleteHeader,
          '--- a/f',
          '+++ /dev/null',
          '@@ -1 +0,0 @@',
          '-one',
          header,
          'new file mode 120000',
          `index ${zero}..${OID_B}`,
        ],
      },
    ])('When $label is rendered', ({ file, kept }) => {
      it('Then the text ends where git stops and the refusal names the pattern', () => {
        // Arrange
        const sut = renderPatchAbbreviated;

        // Act
        const result = sut([first, file, last], style);

        // Assert
        expect(result.text).toBe(textOf([...firstBlock, ...kept]));
        expect(result.refusal?.data).toEqual(refusalData);
      });
    });
  });

  describe('Given a negated pattern written last', () => {
    describe('When the file is rendered', () => {
      it('Then the refusal says so and nothing is left of a plain modify', () => {
        // Arrange
        const heading = { patterns: '!^x', dialect: 'extended' } as const;
        const sut = renderPatchAbbreviated;

        // Act
        const result = sut([{ ...modify, heading }], style);

        // Assert
        expect(result.text).toBe('');
        expect(result.refusal?.data).toEqual({
          code: 'INVALID_HUNK_HEADING_PATTERN',
          pattern: '!^x',
          reason: 'negated-last',
        });
      });
    });
  });

  describe('Given a binary block with a pattern git cannot compile', () => {
    const nul = '\u0000\n';
    const binary = modifyFile('f', nul, `${nul}x`);
    const BINARY_BLOCKS: ReadonlyArray<{ readonly label: string; readonly file: DrivenPatchFile }> =
      [
        { label: 'a modify', file: binary },
        {
          label: 'a mode-only change',
          file: { ...binary, change: { ...modeChanged, newId: OID_A } },
        },
        { label: 'an add', file: addFile('f', nul) },
        { label: 'a delete', file: deleteFile('f', nul) },
        {
          label: 'an empty add said to be binary',
          file: { ...addFile('f', ''), newKind: 'binary' },
        },
        {
          label: 'a text add whose missing side is said to be binary',
          file: { ...addFile('f', 'x\n'), absentKind: 'binary' },
        },
        {
          label: 'an empty delete whose missing side is said to be binary',
          file: { ...deleteFile('f', ''), absentKind: 'binary' },
        },
        { label: 'an exact rename', file: { ...renamed(exact), oldContent: utf8.encode(nul) } },
        {
          label: 'a rename with an edit',
          file: { ...renamed(half), newContent: utf8.encode(nul) },
        },
        { label: 'a type change', file: typeChangeFile('f', nul, nul) },
      ];

    describe.each(BINARY_BLOCKS)('When $label is rendered', ({ file }) => {
      it('Then it is written as without a pattern and nothing is refused', () => {
        // Arrange
        const sut = renderPatchAbbreviated;
        const expected = sut([file, last], style);

        // Act
        const result = sut([{ ...file, heading: invalid, addedHeading: invalid }, last], style);

        // Assert
        expect(result).toStrictEqual(expected);
        expect(result.refusal).toBeUndefined();
      });
    });
  });
});

describe('Given blank context lines to write empty', () => {
  const style = {
    abbreviate: (id: string): string => id,
    highBytes: 'escape',
    suppressBlankEmpty: true,
    indentHeuristic: true,
  } as const;
  const NO_NEWLINE = '\\ No newline at end of file';
  const rows = [
    {
      label: 'a blank line between two changes',
      old: 'a\n\nc\n',
      new: 'A\n\nC\n',
      body: ['-a', '+A', '', '-c', '+C', ''],
    },
    {
      label: 'a blank line that ends the file',
      old: 'a\n\n',
      new: 'A\n\n',
      body: ['-a', '+A', '', ''],
    },
    {
      label: 'a blank line before a last line with no final newline',
      old: 'a\n\nz',
      new: 'A\n\nz',
      body: ['-a', '+A', '', ' z', NO_NEWLINE, ''],
    },
    {
      label: 'a last line of one space with no final newline',
      old: 'a\n ',
      new: 'A\n ',
      body: ['-a', '+A', '  ', NO_NEWLINE, ''],
    },
    {
      label: 'a line holding only a carriage return',
      old: 'a\r\n\r\n',
      new: 'A\r\n\r\n',
      body: ['-a\r', '+A\r', ' \r', ''],
    },
    {
      label: 'blank lines deleted and added',
      old: 'a\n\nb\nc\n',
      new: 'a\nb\n\nc\n',
      body: [' a', '-', ' b', '+', ' c', ''],
    },
  ];

  describe.each(rows)('When renderPatchAbbreviated renders $label', (row) => {
    it('Then only a context line with no text is written empty', () => {
      // Arrange
      const sut = renderPatchAbbreviated;

      // Act
      const result = sut([modifyFile('f', row.old, row.new)], style);

      // Assert
      const lines = result.text.split('\n');
      expect(lines.slice(lines.findIndex((line) => line.startsWith('@@')) + 1)).toStrictEqual(
        row.body,
      );
    });
  });

  describe('When renderPatch renders a blank context line', () => {
    it('Then it keeps its space', () => {
      // Arrange
      const sut = renderPatch;

      // Act
      const result = sut([modifyFile('f', 'a\n\n', 'A\n\n')]);

      // Assert
      expect(result.endsWith('-a\n+A\n \n')).toBe(true);
    });
  });
});

describe('the line diff a patch is rendered with', () => {
  const style = {
    abbreviate: (id: string): string => id,
    highBytes: 'escape',
    suppressBlankEmpty: false,
    indentHeuristic: true,
  } as const;
  const bodyOf = (text: string): ReadonlyArray<string> => {
    const lines = text.split('\n');
    return lines.slice(lines.findIndex((line) => line.startsWith('@@')));
  };
  const oneCharacterALine = (content: string): string => `${content.split('').join('\n')}\n`;
  const differing = modifyFile(
    'f',
    oneCharacterALine('b{{bc{d}{a'),
    oneCharacterALine('{adc{bb}d{'),
  );

  describe.each([
    { before: 'a modify', file: modifyFile('a', '1\n', '2\n') },
    { before: 'an add', file: addFile('a', '1\n') },
    { before: 'a delete', file: deleteFile('a', '1\n') },
    { before: 'a binary modify', file: modifyFile('a', '\0', '\0\0') },
  ])('Given $before driven with patience before a file with no algorithm', ({ file }) => {
    describe('When renderPatchAbbreviated renders both', () => {
      it('Then the second is matched with patience too', () => {
        // Arrange
        const sut = renderPatchAbbreviated;
        const own = sut([{ ...differing, algorithm: 'patience' }], style).text;

        // Act
        const result = sut([{ ...file, algorithm: 'patience' }, differing], style);

        // Assert
        expect(result.text.endsWith(own)).toBe(true);
      });
    });
  });

  describe('Given a file driven with patience before one driven with myers', () => {
    describe('When renderPatchAbbreviated renders both', () => {
      it('Then the second keeps its own algorithm', () => {
        // Arrange
        const sut = renderPatchAbbreviated;
        const own = sut([{ ...differing, algorithm: 'myers' }], style).text;
        const first = { ...modifyFile('a', '1\n', '2\n'), algorithm: 'patience' } as const;

        // Act
        const result = sut([first, { ...differing, algorithm: 'myers' }], style);

        // Assert
        expect(result.text.endsWith(own)).toBe(true);
      });
    });
  });

  describe.each([
    {
      algorithm: 'myers',
      body: ['-b', '-{', ' {', '-b', '+a', '+d', ' c', ' {', '-d', '+b', '+b', ' }', '+d'],
      tail: [' {', '-a'],
    },
    {
      algorithm: 'patience',
      body: ['-b', ' {', '-{', '-b', '+a', '+d', ' c', ' {', '-d', '+b', '+b', ' }', '+d'],
      tail: [' {', '-a'],
    },
    {
      algorithm: 'histogram',
      body: ['-b', '-{', '-{', '-b', '-c', '-{', '-d', '-}', ' {', ' a', '+d', '+c', '+{'],
      tail: ['+b', '+b', '+}', '+d', '+{'],
    },
  ] as const)('Given a file driven with the $algorithm algorithm', ({ algorithm, body, tail }) => {
    describe('When renderPatchAbbreviated renders it', () => {
      it('Then the hunk holds the lines that algorithm matches', () => {
        // Arrange
        const sut = renderPatchAbbreviated;

        // Act
        const result = sut([{ ...differing, algorithm }], style);

        // Assert
        expect(bodyOf(result.text)).toStrictEqual(['@@ -1,10 +1,10 @@', ...body, ...tail, '']);
      });
    });
  });

  describe.each([
    { indentHeuristic: true, body: [' x', ' ', '+f {', '+b', '+}', '+', ' f {', ' a', ' }'] },
    { indentHeuristic: false, body: [' f {', '+b', '+}', '+', '+f {', ' a', ' }'] },
  ])('Given indentHeuristic $indentHeuristic and a block added above its twin', (row) => {
    describe('When renderPatchAbbreviated renders it', () => {
      it('Then the added group is where git places it', () => {
        // Arrange
        const sut = renderPatchAbbreviated;
        const file = modifyFile('f', 'x\n\nf {\na\n}\n', 'x\n\nf {\nb\n}\n\nf {\na\n}\n');

        // Act
        const result = sut([file], { ...style, indentHeuristic: row.indentHeuristic });

        // Assert
        expect(bodyOf(result.text).slice(1, -1).slice(-row.body.length)).toStrictEqual(row.body);
      });
    });
  });
});
