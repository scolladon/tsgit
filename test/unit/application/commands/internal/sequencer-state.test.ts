import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import {
  clearSequencer,
  readAbortSafety,
  readSequencerHead,
  readSequencerOpts,
  readSequencerTodo,
  writeAbortSafety,
  writeSequencerHead,
  writeSequencerOpts,
  writeSequencerTodo,
} from '../../../../../src/application/commands/internal/sequencer-state.js';
import { writeObject } from '../../../../../src/application/primitives/write-object.js';
import type { TsgitError } from '../../../../../src/domain/error.js';
import type { Blob, ObjectId } from '../../../../../src/domain/objects/index.js';

type Ctx = ReturnType<typeof createMemoryContext>;
const seqPath = (ctx: Ctx, name: string): string => `${ctx.layout.gitDir}/sequencer/${name}`;
const OID_A = 'a'.repeat(40) as ObjectId;
const OID_B = 'b'.repeat(40) as ObjectId;
const blobOf = (n: number): Blob => ({
  type: 'blob',
  id: '' as ObjectId,
  content: new Uint8Array([n]),
});

describe('sequencer-state', () => {
  describe('Given head', () => {
    describe('When a head oid is written then read', () => {
      it('Then the file holds the oid + LF and reads back the oid', async () => {
        // Arrange
        const ctx = createMemoryContext();

        // Act
        await writeSequencerHead(ctx, OID_A);

        // Assert
        expect(await ctx.fs.readUtf8(seqPath(ctx, 'head'))).toBe(`${OID_A}\n`);
        expect(await readSequencerHead(ctx)).toBe(OID_A);
      });
    });

    describe('When head is absent', () => {
      it('Then read returns undefined', async () => {
        // Arrange
        const ctx = createMemoryContext();

        // Act
        const result = await readSequencerHead(ctx);

        // Assert
        expect(result).toBeUndefined();
      });
    });

    describe('When head is corrupt', () => {
      it('Then read throws INVALID_OBJECT_ID', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(seqPath(ctx, 'head'), 'garbage\n');

        // Act
        let caught: TsgitError | undefined;
        try {
          await readSequencerHead(ctx);
        } catch (err) {
          caught = err as TsgitError;
        }

        if (caught === undefined) {
          throw new Error('expected the operation to throw');
        }

        // Assert
        expect(caught.data.code).toBe('INVALID_OBJECT_ID');
      });
    });
  });

  describe('Given abort-safety', () => {
    describe('When an oid is written then read', () => {
      it('Then the file holds the oid + LF and reads back the oid', async () => {
        // Arrange
        const ctx = createMemoryContext();

        // Act
        await writeAbortSafety(ctx, OID_B);

        // Assert
        expect(await ctx.fs.readUtf8(seqPath(ctx, 'abort-safety'))).toBe(`${OID_B}\n`);
        expect(await readAbortSafety(ctx)).toBe(OID_B);
      });
    });

    describe('When abort-safety is absent', () => {
      it('Then read returns undefined', async () => {
        // Arrange
        const ctx = createMemoryContext();

        // Act
        const result = await readAbortSafety(ctx);

        // Assert
        expect(result).toBeUndefined();
      });
    });
  });

  describe('Given todo', () => {
    describe('When entries of stored objects are written then read', () => {
      it('Then writes the 7-character abbreviations and reads back the full ids', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const idA = await writeObject(ctx, blobOf(1));
        const idB = await writeObject(ctx, blobOf(2));
        const entries = [
          { command: 'pick' as const, oid: idA, subject: 'c1' },
          { command: 'pick' as const, oid: idB, subject: 'c2' },
        ];

        // Act
        await writeSequencerTodo(ctx, entries);
        const result = await readSequencerTodo(ctx);

        // Assert
        expect(await ctx.fs.readUtf8(seqPath(ctx, 'todo'))).toBe(
          `pick ${idA.slice(0, 7)} c1\npick ${idB.slice(0, 7)} c2\n`,
        );
        expect(result).toEqual([
          { command: 'pick', oid: idA, subject: 'c1', written: idA.slice(0, 7) },
          { command: 'pick', oid: idB, subject: 'c2', written: idB.slice(0, 7) },
        ]);
      });
    });

    describe('When a subject holding an escaped byte is written then read', () => {
      it('Then the file holds the byte and the escape comes back', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const id = await writeObject(ctx, blobOf(1));
        const todoSubject = 'caf\uDCE9';
        const sut = writeSequencerTodo;

        // Act
        await sut(ctx, [{ command: 'pick', oid: id, subject: todoSubject }]);
        const result = await readSequencerTodo(ctx);

        // Assert
        const onDisk = await ctx.fs.read(seqPath(ctx, 'todo'));
        expect(Array.from(onDisk.subarray(-5))).toEqual([0x63, 0x61, 0x66, 0xe9, 0x0a]);
        expect(result).toEqual([
          { command: 'pick', oid: id, subject: todoSubject, written: id.slice(0, 7) },
        ]);
      });
    });

    describe('When revert-keyword entries are written then read', () => {
      it('Then writes revert lines and reads them back preserving the command', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const idA = await writeObject(ctx, blobOf(1));
        const idB = await writeObject(ctx, blobOf(2));
        const entries = [
          { command: 'revert' as const, oid: idA, subject: 'Revert "c1"' },
          { command: 'revert' as const, oid: idB, subject: 'Revert "c2"' },
        ];

        // Act
        await writeSequencerTodo(ctx, entries);
        const result = await readSequencerTodo(ctx);

        // Assert
        expect(await ctx.fs.readUtf8(seqPath(ctx, 'todo'))).toBe(
          `revert ${idA.slice(0, 7)} Revert "c1"\nrevert ${idB.slice(0, 7)} Revert "c2"\n`,
        );
        expect(result).toEqual([
          { command: 'revert', oid: idA, subject: 'Revert "c1"', written: idA.slice(0, 7) },
          { command: 'revert', oid: idB, subject: 'Revert "c2"', written: idB.slice(0, 7) },
        ]);
      });
    });

    describe('When the todo is written beside a rival object sharing the first 7 hex digits', () => {
      it('Then the line is lengthened past the shared prefix', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const id = await writeObject(ctx, blobOf(1));
        const differing = id[7] === '0' ? '1' : '0';
        const rival = `${id.slice(2, 7)}${differing}${'0'.repeat(32)}`;
        await ctx.fs.write(
          `${ctx.layout.gitDir}/objects/${id.slice(0, 2)}/${rival}`,
          new Uint8Array([1]),
        );

        // Act
        await writeSequencerTodo(ctx, [{ command: 'pick', oid: id, subject: 's' }]);
        const sut = await ctx.fs.readUtf8(seqPath(ctx, 'todo'));

        // Assert
        expect(sut).toBe(`pick ${id.slice(0, 8)} s\n`);
      });
    });

    describe.each([
      ['12', 12],
      ['no', 40],
    ])('When the todo is written under core.abbrev = %s', (raw, length) => {
      it(`Then each line holds ${length} characters`, async () => {
        // Arrange
        const ctx = createMemoryContext();
        const id = await writeObject(ctx, blobOf(1));
        await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/config`, `[core]\n\tabbrev = ${raw}\n`);

        // Act
        await writeSequencerTodo(ctx, [{ command: 'pick', oid: id, subject: 's' }]);
        const sut = await ctx.fs.readUtf8(seqPath(ctx, 'todo'));

        // Assert
        expect(sut).toBe(`pick ${id.slice(0, length)} s\n`);
      });
    });

    describe("When the todo holds git's abbreviated oids", () => {
      it('Then read resolves them against the object store', async () => {
        // Arrange
        const ctx = createMemoryContext();
        const id = await writeObject(ctx, blobOf(0x42));
        await ctx.fs.writeUtf8(seqPath(ctx, 'todo'), `pick ${id.slice(0, 7)} subj\n`);

        // Act
        const result = await readSequencerTodo(ctx);

        // Assert
        expect(result).toEqual([
          { command: 'pick', oid: id, subject: 'subj', written: id.slice(0, 7) },
        ]);
      });
    });

    describe('When the todo is absent', () => {
      it('Then read returns undefined', async () => {
        // Arrange
        const ctx = createMemoryContext();

        // Act
        const result = await readSequencerTodo(ctx);

        // Assert
        expect(result).toBeUndefined();
      });
    });

    describe('When the todo references an unknown oid', () => {
      it('Then read throws INVALID_SEQUENCER_TODO', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(seqPath(ctx, 'todo'), 'pick deadbeef gone\n');

        // Act
        let caught: TsgitError | undefined;
        try {
          await readSequencerTodo(ctx);
        } catch (err) {
          caught = err as TsgitError;
        }

        if (caught === undefined) {
          throw new Error('expected the operation to throw');
        }

        // Assert
        expect(caught.data.code).toBe('INVALID_SEQUENCER_TODO');
      });
    });
  });

  describe('Given opts', () => {
    describe('When non-default options are written then read', () => {
      it('Then only the set keys are written in git-config format', async () => {
        // Arrange
        const ctx = createMemoryContext();

        // Act
        await writeSequencerOpts(ctx, { noCommit: true, recordOrigin: true, allowEmpty: false });

        // Assert
        expect(await ctx.fs.readUtf8(seqPath(ctx, 'opts'))).toBe(
          '[options]\n\tno-commit = true\n\trecord-origin = true\n',
        );
        expect(await readSequencerOpts(ctx)).toEqual({
          noCommit: true,
          recordOrigin: true,
          allowEmpty: false,
        });
      });
    });

    describe('When all options are default', () => {
      it('Then no opts file is written and read returns all-false', async () => {
        // Arrange
        const ctx = createMemoryContext();

        // Act
        await writeSequencerOpts(ctx, { noCommit: false, recordOrigin: false, allowEmpty: false });

        // Assert
        expect(await ctx.fs.exists(seqPath(ctx, 'opts'))).toBe(false);
        expect(await readSequencerOpts(ctx)).toEqual({
          noCommit: false,
          recordOrigin: false,
          allowEmpty: false,
        });
      });
    });

    describe('When git wrote an allow-empty opts file', () => {
      it('Then read parses allow-empty true', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(
          seqPath(ctx, 'opts'),
          '[options]\n\tno-commit = true\n\tallow-empty = true\n',
        );

        // Act
        const result = await readSequencerOpts(ctx);

        // Assert
        expect(result).toEqual({ noCommit: true, recordOrigin: false, allowEmpty: true });
      });
    });
  });

  describe('Given clearSequencer', () => {
    describe('When the sequencer directory exists', () => {
      it('Then it is removed entirely', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await writeSequencerHead(ctx, OID_A);
        await writeSequencerTodo(ctx, [{ command: 'pick', oid: OID_A, subject: 'c1' }]);

        // Act
        await clearSequencer(ctx);

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer`)).toBe(false);
      });
    });

    describe('When the sequencer directory is absent', () => {
      it('Then clear is a no-op', async () => {
        // Arrange
        const ctx = createMemoryContext();

        // Act
        await clearSequencer(ctx);

        // Assert
        expect(await ctx.fs.exists(`${ctx.layout.gitDir}/sequencer`)).toBe(false);
      });
    });
  });

  describe('Given opts written one flag at a time', () => {
    describe.each([
      ['no-commit', { noCommit: true, recordOrigin: false, allowEmpty: false }],
      ['record-origin', { noCommit: false, recordOrigin: true, allowEmpty: false }],
      ['allow-empty', { noCommit: false, recordOrigin: false, allowEmpty: true }],
    ])('When only %s is set', (key, opts) => {
      it(`Then the file holds exactly that one key and round-trips`, async () => {
        // Arrange
        const ctx = createMemoryContext();

        // Act
        await writeSequencerOpts(ctx, opts);

        // Assert — exactly one option line is serialised (kills per-flag guards).
        expect(await ctx.fs.readUtf8(seqPath(ctx, 'opts'))).toBe(`[options]\n\t${key} = true\n`);
        expect(await readSequencerOpts(ctx)).toEqual(opts);
      });
    });
  });

  describe('Given an opts file with a non-options section carrying the key', () => {
    describe('When read', () => {
      it('Then the key is ignored unless it lives under [options]', async () => {
        // Arrange — `allow-empty` sits under [core], never under [options].
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(
          seqPath(ctx, 'opts'),
          '[core]\n\tallow-empty = true\n[options]\n\tno-commit = true\n',
        );

        // Act
        const result = await readSequencerOpts(ctx);

        // Assert
        expect(result).toEqual({ noCommit: true, recordOrigin: false, allowEmpty: false });
      });
    });
  });

  describe('Given an opts file whose option key carries an explicit false value', () => {
    describe('When read', () => {
      it('Then the key reads false rather than matching on key presence alone', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(seqPath(ctx, 'opts'), '[options]\n\tno-commit = false\n');

        // Act
        const result = await readSequencerOpts(ctx);

        // Assert
        expect(result).toEqual({ noCommit: false, recordOrigin: false, allowEmpty: false });
      });
    });
  });

  describe('Given a todo referencing an unresolvable oid', () => {
    describe('When read', () => {
      it('Then the INVALID_SEQUENCER_TODO reason echoes the unresolved oid', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(seqPath(ctx, 'todo'), 'pick c0ffee00 ghost\n');

        // Act
        let caught: TsgitError | undefined;
        try {
          await readSequencerTodo(ctx);
        } catch (err) {
          caught = err as TsgitError;
        }

        if (caught === undefined) {
          throw new Error('expected the operation to throw');
        }

        // Assert
        expect(caught.data.code).toBe('INVALID_SEQUENCER_TODO');
        expect((caught.data as { reason: string }).reason).toContain('c0ffee00');
      });
    });
  });
});
