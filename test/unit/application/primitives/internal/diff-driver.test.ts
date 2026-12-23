import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { diffDriverReader } from '../../../../../src/application/primitives/internal/diff-driver.js';
import { BUILTIN_HEADINGS } from '../../../../../src/domain/diff/builtin-headings.js';
import type { PatchFile } from '../../../../../src/domain/diff/patch-serializer.js';
import { MAX_SCORE } from '../../../../../src/domain/diff/similarity.js';
import type { FileMode, FilePath, ObjectId } from '../../../../../src/domain/objects/index.js';
import { FILE_MODE } from '../../../../../src/domain/objects/index.js';
import type { Context } from '../../../../../src/ports/context.js';

const OID_A = 'a'.repeat(40) as ObjectId;
const OID_B = 'b'.repeat(40) as ObjectId;
const utf8 = new TextEncoder();

const DEFAULT_BINARY = '[diff "default"]\n\tbinary = true\n';
const threshold = (bytes: number): string => `[core]\n\tbigFileThreshold = ${bytes}\n`;
const driver = (name: string, binary: boolean): string =>
  `[diff "${name}"]\n\tbinary = ${binary}\n`;

const contextWith = async (attributes: string, config: string): Promise<Context> => {
  const ctx = createMemoryContext();
  await ctx.fs.writeUtf8(`${ctx.layout.workDir}/.gitattributes`, attributes);
  await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, config);
  return ctx;
};

const modified = (size: number, mode: FileMode = FILE_MODE.REGULAR): PatchFile => ({
  change: {
    type: 'modify',
    path: 'f' as FilePath,
    oldId: OID_A,
    newId: OID_B,
    oldMode: mode,
    newMode: mode,
  },
  oldContent: utf8.encode('x'.repeat(size)),
  newContent: utf8.encode('y'.repeat(size)),
});

interface VerdictRow {
  readonly label: string;
  readonly attributes: string;
  readonly config: string;
  readonly size?: number;
  readonly mode?: FileMode;
  readonly kind: 'binary' | 'text' | undefined;
}

const ROWS: ReadonlyArray<VerdictRow> = [
  { label: 'no attribute and no config', attributes: '', config: '', kind: undefined },
  { label: '-diff', attributes: 'f -diff\n', config: '', kind: 'binary' },
  { label: 'bare diff', attributes: 'f diff\n', config: DEFAULT_BINARY, kind: 'text' },
  {
    label: 'a configured driver that says binary',
    attributes: 'f diff=cfg\n',
    config: driver('cfg', true),
    kind: 'binary',
  },
  {
    label: 'a builtin driver under diff.default.binary',
    attributes: 'f diff=python\n',
    config: DEFAULT_BINARY,
    kind: undefined,
  },
  {
    label: 'an unknown driver under diff.default.binary',
    attributes: 'f diff=nosuch\n',
    config: DEFAULT_BINARY,
    kind: 'binary',
  },
  {
    label: 'no attribute under diff.default.binary',
    attributes: '',
    config: DEFAULT_BINARY,
    kind: 'binary',
  },
  {
    label: '-diff on an executable file',
    attributes: 'f -diff\n',
    config: '',
    mode: FILE_MODE.EXECUTABLE,
    kind: 'binary',
  },
  {
    label: '-diff on a symlink',
    attributes: 'f -diff\n',
    config: '',
    mode: FILE_MODE.SYMLINK,
    kind: undefined,
  },
  {
    label: 'bare diff on a symlink under diff.default.binary',
    attributes: 'f diff\n',
    config: DEFAULT_BINARY,
    mode: FILE_MODE.SYMLINK,
    kind: 'binary',
  },
  {
    label: 'a size equal to the threshold',
    attributes: '',
    config: threshold(10),
    size: 10,
    kind: undefined,
  },
  {
    label: 'a size above the threshold',
    attributes: '',
    config: threshold(10),
    size: 11,
    kind: 'binary',
  },
  { label: 'a threshold of 0', attributes: '', config: threshold(0), size: 1, kind: 'binary' },
  {
    label: 'bare diff above the threshold',
    attributes: 'f diff\n',
    config: threshold(10),
    size: 11,
    kind: 'text',
  },
  {
    label: 'a driver saying text above the threshold',
    attributes: 'f diff=cfg\n',
    config: `${threshold(10)}${driver('cfg', false)}`,
    size: 11,
    kind: 'text',
  },
  {
    label: 'a symlink above the threshold',
    attributes: '',
    config: threshold(10),
    size: 11,
    mode: FILE_MODE.SYMLINK,
    kind: 'binary',
  },
  {
    label: 'a gitlink above the threshold',
    attributes: '',
    config: threshold(10),
    size: 11,
    mode: FILE_MODE.GITLINK,
    kind: undefined,
  },
];

describe('diffDriverReader', () => {
  describe.each(ROWS)('Given $label', (row) => {
    describe('When a modify is driven', () => {
      it('Then both sides take that verdict', async () => {
        // Arrange
        const ctx = await contextWith(row.attributes, row.config);
        const file = modified(row.size ?? 1, row.mode);
        const reader = diffDriverReader(ctx);
        const sut = reader.drive;

        // Act
        const [result] = await sut([file]);

        // Assert
        expect([result?.oldKind, result?.newKind]).toEqual([row.kind, row.kind]);
      });
    });
  });

  describe('Given diff.default.binary and a text driver for the path', () => {
    const config = `${DEFAULT_BINARY}${driver('cfg', false)}`;

    describe('When an add is driven', () => {
      it('Then the missing side takes the default driver verdict', async () => {
        // Arrange
        const ctx = await contextWith('f diff=cfg\n', config);
        const file: PatchFile = {
          change: { type: 'add', newPath: 'f' as FilePath, newId: OID_A, newMode: '100644' },
          newContent: utf8.encode('x\n'),
        };
        const reader = diffDriverReader(ctx);
        const sut = reader.drive;

        // Act
        const [result] = await sut([file]);

        // Assert
        expect(result).toEqual({ ...file, newKind: 'text', absentKind: 'binary' });
      });
    });

    describe('When a delete is driven', () => {
      it('Then the missing side takes the default driver verdict', async () => {
        // Arrange
        const ctx = await contextWith('f diff=cfg\n', config);
        const file: PatchFile = {
          change: { type: 'delete', oldPath: 'f' as FilePath, oldId: OID_A, oldMode: '100644' },
          oldContent: utf8.encode('x\n'),
        };
        const reader = diffDriverReader(ctx);
        const sut = reader.drive;

        // Act
        const [result] = await sut([file]);

        // Assert
        expect(result).toEqual({ ...file, oldKind: 'text', absentKind: 'binary' });
      });
    });
  });

  describe('Given attributes that differ between the two paths of a rename', () => {
    describe('When it is driven', () => {
      it('Then each side takes the verdict of its own path', async () => {
        // Arrange
        const ctx = await contextWith('old -diff\nnew diff\n', '');
        const file: PatchFile = {
          change: {
            type: 'rename',
            oldPath: 'old' as FilePath,
            newPath: 'new' as FilePath,
            oldId: OID_A,
            newId: OID_B,
            oldMode: '100644',
            newMode: '100644',
            similarity: { score: MAX_SCORE / 2, maxScore: MAX_SCORE },
          },
          oldContent: utf8.encode('x\n'),
          newContent: utf8.encode('y\n'),
        };
        const reader = diffDriverReader(ctx);
        const sut = reader.drive;

        // Act
        const [result] = await sut([file]);

        // Assert
        expect([result?.oldKind, result?.newKind]).toEqual(['binary', 'text']);
      });
    });
  });

  describe('Given an exact rename, which carries no content', () => {
    describe('When it is driven under a threshold of 0', () => {
      it('Then no side is weighed', async () => {
        // Arrange
        const ctx = await contextWith('', threshold(0));
        const file: PatchFile = {
          change: {
            type: 'rename',
            oldPath: 'old' as FilePath,
            newPath: 'new' as FilePath,
            oldId: OID_A,
            newId: OID_A,
            oldMode: '100644',
            newMode: '100644',
            similarity: { score: MAX_SCORE, maxScore: MAX_SCORE },
          },
        };
        const reader = diffDriverReader(ctx);
        const sut = reader.drive;

        // Act
        const [result] = await sut([file]);

        // Assert
        expect(result).toEqual(file);
      });
    });
  });
});

const patternsOf = (patterns: string) => ({ patterns, dialect: 'extended' });
const driverHeading = (name: string): string => `[diff "${name}"]\n\txfuncname = ${name}\n`;
const HEADINGS = `${driverHeading('a')}${driverHeading('b')}${driverHeading('default')}[diff "none"]\n\tbinary = false\n[diff "emp"]\n`;

interface HeadingRow {
  readonly label: string;
  readonly attributes: string;
  readonly patterns: string | undefined;
  readonly mode?: FileMode;
}

const HEADING_ROWS: ReadonlyArray<HeadingRow> = [
  { label: 'a driver with a pattern', attributes: 'f diff=a\n', patterns: 'a' },
  { label: 'no attribute', attributes: '', patterns: 'default' },
  { label: 'an unknown driver', attributes: 'f diff=nosuch\n', patterns: 'default' },
  { label: 'an empty driver section', attributes: 'f diff=emp\n', patterns: 'default' },
  { label: 'diff=default', attributes: 'f diff=default\n', patterns: 'default' },
  { label: 'a symlink', attributes: 'f diff=a\n', patterns: 'default', mode: FILE_MODE.SYMLINK },
  { label: 'a bare diff', attributes: 'f diff\n', patterns: undefined },
  { label: '-diff', attributes: 'f -diff\n', patterns: undefined },
  { label: 'a driver with no pattern', attributes: 'f diff=none\n', patterns: undefined },
  { label: 'an inherited property name', attributes: 'f diff=constructor\n', patterns: 'default' },
];

const BUILTIN_ROWS: ReadonlyArray<{ readonly label: string; readonly config: string }> = [
  { label: 'no config', config: '' },
  { label: 'diff.default.xfuncname set', config: driverHeading('default') },
  { label: 'a section that sets only binary', config: '[diff "python"]\n\tbinary = false\n' },
];

const renamed: PatchFile = {
  change: {
    type: 'rename',
    oldPath: 'old' as FilePath,
    newPath: 'new' as FilePath,
    oldId: OID_A,
    newId: OID_B,
    oldMode: '100644',
    newMode: '100644',
    similarity: { score: MAX_SCORE / 2, maxScore: MAX_SCORE },
  },
  oldContent: utf8.encode('x\n'),
  newContent: utf8.encode('y\n'),
};

const SIDE_ROWS: ReadonlyArray<{
  readonly label: string;
  readonly attributes: string;
  readonly patterns: string;
}> = [
  { label: 'two drivers with patterns', attributes: 'old diff=a\nnew diff=b\n', patterns: 'a' },
  {
    label: 'a pattern on the new side only',
    attributes: 'old diff=none\nnew diff=b\n',
    patterns: 'b',
  },
  { label: 'a pattern on the old side only', attributes: 'old diff=a\nnew diff\n', patterns: 'a' },
];

describe('diffDriverReader hunk headings', () => {
  describe.each(HEADING_ROWS)('Given $label', (row) => {
    describe('When a modify is driven', () => {
      it('Then the file takes the patterns git would read by', async () => {
        // Arrange
        const ctx = await contextWith(row.attributes, HEADINGS);
        const reader = diffDriverReader(ctx);
        const sut = reader.drive;

        // Act
        const [result] = await sut([modified(1, row.mode)]);

        // Assert
        const expected = row.patterns === undefined ? undefined : patternsOf(row.patterns);
        expect(result?.heading).toStrictEqual(expected);
      });
    });
  });

  describe.each(BUILTIN_ROWS)('Given a built-in driver with $label', (row) => {
    describe('When a modify is driven', () => {
      it('Then the file takes the built-in patterns', async () => {
        // Arrange
        const ctx = await contextWith('f diff=python\n', row.config);
        const reader = diffDriverReader(ctx);
        const sut = reader.drive;

        // Act
        const [result] = await sut([modified(1)]);

        // Assert
        expect(result?.heading).toStrictEqual(BUILTIN_HEADINGS.get('python'));
      });
    });
  });

  describe('Given a built-in driver with a configured pattern', () => {
    describe('When a modify is driven', () => {
      it('Then the configured patterns replace the built-in ones', async () => {
        // Arrange
        const ctx = await contextWith('f diff=python\n', driverHeading('python'));
        const reader = diffDriverReader(ctx);
        const sut = reader.drive;

        // Act
        const [result] = await sut([modified(1)]);

        // Assert
        expect(result?.heading).toStrictEqual(patternsOf('python'));
      });
    });
  });

  describe.each(SIDE_ROWS)('Given a rename with $label', (row) => {
    describe('When it is driven', () => {
      it("Then the old side's patterns win, else the new side's", async () => {
        // Arrange
        const ctx = await contextWith(row.attributes, HEADINGS);
        const reader = diffDriverReader(ctx);
        const sut = reader.drive;

        // Act
        const [result] = await sut([renamed]);

        // Assert
        expect(result?.heading).toStrictEqual(patternsOf(row.patterns));
      });
    });
  });
});

const added = (mode: FileMode = FILE_MODE.REGULAR): PatchFile => ({
  change: { type: 'add', newPath: 'f' as FilePath, newId: OID_B, newMode: mode },
  newContent: utf8.encode('y\n'),
});
const deleted: PatchFile = {
  change: { type: 'delete', oldPath: 'f' as FilePath, oldId: OID_A, oldMode: FILE_MODE.REGULAR },
  oldContent: utf8.encode('x\n'),
};
const typeChanged = (oldMode: FileMode, newMode: FileMode): PatchFile => ({
  change: {
    type: 'type-change',
    path: 'f' as FilePath,
    oldId: OID_A,
    newId: OID_B,
    oldMode,
    newMode,
  },
  oldContent: utf8.encode('x\n'),
  newContent: utf8.encode('y\n'),
});

const WITH_DEFAULT = HEADINGS;
const WITHOUT_DEFAULT = `${driverHeading('a')}[diff "none"]\n\tbinary = false\n`;

interface MissingSideRow {
  readonly label: string;
  readonly file: PatchFile;
  readonly attributes: string;
  readonly config: string;
  readonly heading: string | undefined;
  readonly addedHeading?: string;
}

const MISSING_SIDE_ROWS: ReadonlyArray<MissingSideRow> = [
  {
    label: 'an add, a pattern on the default driver',
    file: added(),
    attributes: 'f diff=a\n',
    config: WITH_DEFAULT,
    heading: 'default',
  },
  {
    label: 'an add, no pattern on the default driver',
    file: added(),
    attributes: 'f diff=a\n',
    config: WITHOUT_DEFAULT,
    heading: 'a',
  },
  {
    label: 'a delete of a file whose driver has a pattern',
    file: deleted,
    attributes: 'f diff=a\n',
    config: WITH_DEFAULT,
    heading: 'a',
  },
  {
    label: 'a delete of a file whose driver has no pattern',
    file: deleted,
    attributes: 'f diff=none\n',
    config: WITH_DEFAULT,
    heading: 'default',
  },
  {
    label: 'a file turned symlink, a pattern on the default driver',
    file: typeChanged(FILE_MODE.REGULAR, FILE_MODE.SYMLINK),
    attributes: 'f diff=a\n',
    config: WITH_DEFAULT,
    heading: 'a',
    addedHeading: 'default',
  },
  {
    label: 'a symlink turned file, a pattern on the default driver',
    file: typeChanged(FILE_MODE.SYMLINK, FILE_MODE.REGULAR),
    attributes: 'f diff=a\n',
    config: WITH_DEFAULT,
    heading: 'default',
    addedHeading: 'default',
  },
  {
    label: 'a file turned symlink, no pattern on the default driver',
    file: typeChanged(FILE_MODE.REGULAR, FILE_MODE.SYMLINK),
    attributes: 'f diff=a\n',
    config: WITHOUT_DEFAULT,
    heading: 'a',
  },
  {
    label: 'a symlink turned file, no pattern on the default driver',
    file: typeChanged(FILE_MODE.SYMLINK, FILE_MODE.REGULAR),
    attributes: 'f diff=a\n',
    config: WITHOUT_DEFAULT,
    heading: undefined,
    addedHeading: 'a',
  },
];

describe('diffDriverReader hunk headings of a block with one side', () => {
  describe.each(MISSING_SIDE_ROWS)('Given $label', (row) => {
    describe('When it is driven', () => {
      it('Then the missing side is read as the default driver, the old side first', async () => {
        // Arrange
        const ctx = await contextWith(row.attributes, row.config);
        const reader = diffDriverReader(ctx);
        const sut = reader.drive;

        // Act
        const [result] = await sut([row.file]);

        // Assert
        const expected = [row.heading, row.addedHeading].map((name) =>
          name === undefined ? undefined : patternsOf(name),
        );
        expect([result?.heading, result?.addedHeading]).toStrictEqual(expected);
      });
    });
  });
});

const algorithmDriver = (name: string, algorithm: string): string =>
  `[diff "${name}"]\n\talgorithm = ${algorithm}\n`;
const ALGORITHMS = [
  algorithmDriver('a', 'patience'),
  algorithmDriver('b', 'histogram'),
  algorithmDriver('default', 'minimal'),
  algorithmDriver('python', 'patience'),
  algorithmDriver('plain', 'nosuch'),
].join('');

const renamedFile: PatchFile = {
  change: {
    type: 'rename',
    oldPath: 'old' as FilePath,
    newPath: 'new' as FilePath,
    oldId: OID_A,
    newId: OID_B,
    oldMode: FILE_MODE.REGULAR,
    newMode: FILE_MODE.REGULAR,
    similarity: { score: MAX_SCORE - 1, maxScore: MAX_SCORE },
  },
  oldContent: utf8.encode('x'),
  newContent: utf8.encode('y'),
};

const ALGORITHM_ROWS = [
  { label: 'a named driver', attributes: 'f diff=a\n', algorithm: 'patience' },
  { label: 'diff.default named', attributes: 'f diff=default\n', algorithm: 'minimal' },
  { label: 'a configured built-in driver', attributes: 'f diff=python\n', algorithm: 'patience' },
  { label: 'a driver with an unknown value', attributes: 'f diff=plain\n', algorithm: undefined },
  { label: 'an unknown driver', attributes: 'f diff=nosuch\n', algorithm: undefined },
  { label: 'no attribute', attributes: '', algorithm: undefined },
  { label: 'a bare diff', attributes: 'f diff\n', algorithm: undefined },
  { label: '-diff', attributes: 'f -diff\n', algorithm: undefined },
] as const;

const TWO_SIDE_ROWS = [
  { label: 'a driver on each side', attributes: 'old diff=a\nnew diff=b\n', algorithm: 'patience' },
  { label: 'a driver on the new side only', attributes: 'new diff=b\n', algorithm: 'histogram' },
] as const;

describe('diffDriverReader line matching', () => {
  describe('Given a gitlink at a path that names a driver', () => {
    describe('When its move is driven', () => {
      it('Then the path alone gives the algorithm', async () => {
        // Arrange
        const ctx = await contextWith('f diff=a\n', ALGORITHMS);
        const reader = diffDriverReader(ctx);
        const file = modified(1);
        const change = { ...file.change, oldMode: FILE_MODE.GITLINK, newMode: FILE_MODE.GITLINK };
        const sut = reader.drive;

        // Act
        const [result] = await sut([{ ...file, change } as PatchFile]);

        // Assert
        expect(result?.algorithm).toBe('patience');
      });
    });
  });

  describe.each(ALGORITHM_ROWS)('Given $label', (row) => {
    describe('When a modify is driven', () => {
      it('Then the file takes the algorithm git would match by', async () => {
        // Arrange
        const ctx = await contextWith(row.attributes, ALGORITHMS);
        const reader = diffDriverReader(ctx);
        const sut = reader.drive;

        // Act
        const [result] = await sut([modified(1)]);

        // Assert
        expect(result?.algorithm).toBe(row.algorithm);
      });
    });
  });

  describe.each(TWO_SIDE_ROWS)('Given $label of a rename', (row) => {
    describe('When it is driven', () => {
      it('Then the old side’s algorithm comes before the new side’s', async () => {
        // Arrange
        const ctx = await contextWith(row.attributes, ALGORITHMS);
        const reader = diffDriverReader(ctx);
        const sut = reader.drive;

        // Act
        const [result] = await sut([renamedFile]);

        // Assert
        expect(result?.algorithm).toBe(row.algorithm);
      });
    });
  });
});
