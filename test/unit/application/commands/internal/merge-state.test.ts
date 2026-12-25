import { describe, expect, it, vi } from 'vitest';
import type { ObjectId } from '../../../../../src/domain/objects/index.js';

// Object verification is updateRef's concern; these suites pin the state layout with ids no store holds.
vi.mock(
  '../../../../../src/application/primitives/internal/ref-target.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('../../../../../src/application/primitives/internal/ref-target.js')
    >()),
    assertRefTargetValid: async () => undefined,
  }),
);

vi.resetModules();
const { createMemoryContext } = await import(
  '../../../../../src/adapters/memory/memory-adapter.js'
);
const { init } = await import('../../../../../src/application/commands/init.js');
const {
  clearSquashMsg,
  readMergeHead,
  readMergeHeads,
  readMergeMsg,
  readOrigHead,
  readSquashMsg,
  readsNoFastForward,
  writeMergeHeads,
  writeMergeMode,
  writeMergeMsg,
  writeOrigHead,
  writeSquashMsg,
} = await import('../../../../../src/application/commands/internal/merge-state.js');

describe('merge-state', () => {
  describe('readsNoFastForward', () => {
    describe.each([
      ['absent', undefined, false],
      ['empty', '', false],
      ['exactly no-ff', 'no-ff', true],
      ['no-ff with a newline', 'no-ff\n', false],
    ])('Given MERGE_MODE %s', (_label, content, expected) => {
      describe('When readsNoFastForward is called', () => {
        it("Then it answers by git's exact comparison", async () => {
          // Arrange
          const ctx = createMemoryContext();
          await init(ctx);
          if (content !== undefined) {
            await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/MERGE_MODE`, content);
          }
          const sut = readsNoFastForward;

          // Act
          const result = await sut(ctx);

          // Assert
          expect(result).toBe(expected);
        });
      });
    });
  });

  describe('writeMergeMode', () => {
    describe.each([
      ['never', 'no-ff'],
      ['allow', ''],
      ['only', ''],
      [undefined, ''],
    ] as const)('Given fastForward %s', (fastForward, expected) => {
      describe('When writeMergeMode is called', () => {
        it("Then MERGE_MODE holds git's bytes", async () => {
          // Arrange
          const ctx = createMemoryContext();
          await init(ctx);
          const sut = writeMergeMode;

          // Act
          await sut(ctx, fastForward);

          // Assert
          const result = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MODE`);
          expect(result).toBe(expected);
        });
      });
    });
  });

  describe('writeMergeHeads', () => {
    describe('Given several heads merged', () => {
      describe('When writeMergeHeads is called', () => {
        it('Then .git/MERGE_HEAD lists each id on its own line, in order', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await init(ctx);
          const sut = writeMergeHeads;

          // Act
          await sut(ctx, ['b'.repeat(40) as ObjectId, 'a'.repeat(40) as ObjectId]);

          // Assert
          const result = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_HEAD`);
          expect(result).toBe(`${'b'.repeat(40)}\n${'a'.repeat(40)}\n`);
        });
      });
    });

    describe('Given a target ObjectId', () => {
      describe('When writeMergeHead is called', () => {
        it('Then .git/MERGE_HEAD contains the id followed by a single newline', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await init(ctx);
          const targetId = 'a'.repeat(40) as ObjectId;

          // Act
          await writeMergeHeads(ctx, [targetId]);

          // Assert — exact content (not just contains), kills mutants that drop the LF.
          const result = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_HEAD`);
          expect(result).toBe(`${'a'.repeat(40)}\n`);
        });
      });
    });

    describe('Given a pre-existing MERGE_HEAD', () => {
      describe('When writeMergeHead is called again', () => {
        it('Then the file is replaced (idempotent overwrite)', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await init(ctx);
          const first = 'a'.repeat(40) as ObjectId;
          const second = 'b'.repeat(40) as ObjectId;

          // Act
          await writeMergeHeads(ctx, [first]);
          await writeMergeHeads(ctx, [second]);

          // Assert
          const result = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_HEAD`);
          expect(result).toBe(`${'b'.repeat(40)}\n`);
        });
      });
    });
  });

  describe('writeMergeMsg', () => {
    describe('Given a merge message', () => {
      describe('When writeMergeMsg is called', () => {
        it('Then .git/MERGE_MSG contains exactly the message (no trailing LF added)', async () => {
          // Arrange the message is stored verbatim, no
          // Conflicts trailer, no LF normalisation.
          const ctx = createMemoryContext();
          await init(ctx);

          // Act
          await writeMergeMsg(ctx, 'Merge branch feature');

          // Assert
          const result = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`);
          expect(result).toBe('Merge branch feature');
        });
      });
    });

    describe('Given a multi-line message', () => {
      describe('When writeMergeMsg is called', () => {
        it('Then the file preserves the lines verbatim', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await init(ctx);
          const message = 'Merge branch feature\n\nResolves the dep upgrade.';

          // Act
          await writeMergeMsg(ctx, message);

          // Assert
          const result = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/MERGE_MSG`);
          expect(result).toBe(message);
        });
      });
    });

    describe('Given a conflict list naming an escaped path', () => {
      describe('When writeMergeMsg is called', () => {
        it('Then the file holds the raw path byte', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await init(ctx);

          // Act
          await writeMergeMsg(ctx, 'Merge\n\n# Conflicts:\n#\t\uDCFF.txt\n');

          // Assert
          const result = await ctx.fs.read(`${ctx.layout.gitDir}/MERGE_MSG`);
          expect(Array.from(result.subarray(-8))).toEqual([
            0x23, 0x09, 0xff, 0x2e, 0x74, 0x78, 0x74, 0x0a,
          ]);
        });
      });
    });

    describe('Given a message without escapes', () => {
      describe('When writeMergeMsg is called', () => {
        it('Then the file is byte-identical to its UTF-8 encoding', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await init(ctx);
          const message = 'Merge é\n\n# Conflicts:\n#\tf\n';

          // Act
          await writeMergeMsg(ctx, message);

          // Assert
          const result = await ctx.fs.read(`${ctx.layout.gitDir}/MERGE_MSG`);
          expect(result).toEqual(new TextEncoder().encode(message));
        });
      });
    });
  });

  describe('writeOrigHead', () => {
    describe('Given a pre-merge HEAD id', () => {
      describe('When writeOrigHead is called', () => {
        it('Then .git/ORIG_HEAD contains the id followed by a single newline', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await init(ctx);
          const oldHead = 'c'.repeat(40) as ObjectId;

          // Act
          await writeOrigHead(ctx, oldHead);

          // Assert
          const result = await ctx.fs.readUtf8(`${ctx.layout.gitDir}/ORIG_HEAD`);
          expect(result).toBe(`${'c'.repeat(40)}\n`);
        });
      });
    });
  });

  describe('readMergeHead', () => {
    describe('Given no MERGE_HEAD file', () => {
      describe('When readMergeHead is called', () => {
        it('Then returns undefined', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await init(ctx);

          // Act
          const result = await readMergeHead(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given a written MERGE_HEAD', () => {
      describe('When readMergeHead is called', () => {
        it('Then returns the recorded ObjectId without the trailing newline', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await init(ctx);
          const targetId = 'd'.repeat(40) as ObjectId;
          await writeMergeHeads(ctx, [targetId]);

          // Act
          const result = await readMergeHead(ctx);

          // Assert
          expect(result).toBe(targetId);
        });
      });
    });

    describe('Given a whitespace-only MERGE_HEAD', () => {
      describe('When readMergeHead is called', () => {
        it('Then returns undefined (defensive: treats as absent)', async () => {
          // Arrange — write a file containing only whitespace.
          const ctx = createMemoryContext();
          await init(ctx);
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/MERGE_HEAD`, '   \n');

          // Act
          const result = await readMergeHead(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given a malformed (non-hex) MERGE_HEAD', () => {
      describe('When readMergeHead is called', () => {
        it('Then throws INVALID_OBJECT_ID with the offending value', async () => {
          // Arrange — a corrupt MERGE_HEAD (e.g., from a mid-write crash)
          // must NOT silently produce a malformed second parent. The
          // validation gate ensures `commit` cannot build a corrupt commit
          // object from poisoned state.
          const ctx = createMemoryContext();
          await init(ctx);
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/MERGE_HEAD`, 'not-a-hex-oid\n');

          // Act
          let caught: unknown;
          try {
            await readMergeHead(ctx);
          } catch (err) {
            caught = err;
          }

          // Assert
          const data = (caught as { data?: { code?: string; value?: string } })?.data;
          expect(data?.code).toBe('INVALID_OBJECT_ID');
          expect(data?.value).toBe('not-a-hex-oid');
        });
      });
    });
  });

  describe('readMergeHeads', () => {
    describe('Given a whitespace-only MERGE_HEAD', () => {
      describe('When readMergeHeads is called', () => {
        it('Then no head list is returned rather than an empty one', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await init(ctx);
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/MERGE_HEAD`, '   \n\n');
          const sut = readMergeHeads;

          // Act
          const result = await sut(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });
  });

  describe('readOrigHead', () => {
    describe('Given no ORIG_HEAD file', () => {
      describe('When readOrigHead is called', () => {
        it('Then returns undefined', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await init(ctx);

          // Act
          const result = await readOrigHead(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given a written ORIG_HEAD', () => {
      describe('When readOrigHead is called', () => {
        it('Then returns the recorded ObjectId without the trailing newline', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await init(ctx);
          const preMergeHead = 'e'.repeat(40) as ObjectId;
          await writeOrigHead(ctx, preMergeHead);

          // Act
          const result = await readOrigHead(ctx);

          // Assert
          expect(result).toBe(preMergeHead);
        });
      });
    });

    describe('Given a whitespace-only ORIG_HEAD', () => {
      describe('When readOrigHead is called', () => {
        it('Then returns undefined (defensive: treats as absent)', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await init(ctx);
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/ORIG_HEAD`, '   \n');

          // Act
          const result = await readOrigHead(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given a malformed (non-hex) ORIG_HEAD', () => {
      describe('When readOrigHead is called', () => {
        it('Then reads as absent, as git reads a broken ref', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await init(ctx);
          await ctx.fs.writeUtf8(`${ctx.layout.gitDir}/ORIG_HEAD`, 'not-a-hex-oid\n');

          // Act
          const result = await readOrigHead(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });
  });

  describe('readMergeMsg', () => {
    describe('Given no MERGE_MSG file', () => {
      describe('When readMergeMsg is called', () => {
        it('Then returns undefined', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await init(ctx);

          // Act
          const result = await readMergeMsg(ctx);

          // Assert
          expect(result).toBeUndefined();
        });
      });
    });

    describe('Given a written MERGE_MSG', () => {
      describe('When readMergeMsg is called', () => {
        it('Then returns the verbatim content', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await init(ctx);
          await writeMergeMsg(ctx, 'Merge branch feature\nbody');

          // Act
          const result = await readMergeMsg(ctx);

          // Assert
          expect(result).toBe('Merge branch feature\nbody');
        });
      });
    });

    describe('Given a MERGE_MSG holding a byte outside UTF-8', () => {
      describe('When readMergeMsg is called', () => {
        it('Then the byte reads as its escape', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await init(ctx);
          await ctx.fs.write(
            `${ctx.layout.gitDir}/MERGE_MSG`,
            new Uint8Array([0x63, 0x61, 0x66, 0xe9, 0x0a]),
          );
          const sut = readMergeMsg;

          // Act
          const result = await sut(ctx);

          // Assert
          expect(result).toBe('caf\uDCE9\n');
        });
      });
    });
  });

  describe('writeSquashMsg', () => {
    describe('Given a draft holding an escaped byte', () => {
      describe('When writeSquashMsg is called', () => {
        it('Then the file holds the byte and the escape comes back', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await init(ctx);
          const sut = writeSquashMsg;

          // Act
          await sut(ctx, 'caf\uDCE9\n');
          const result = await readSquashMsg(ctx);

          // Assert
          const onDisk = await ctx.fs.read(`${ctx.layout.gitDir}/SQUASH_MSG`);
          expect(Array.from(onDisk)).toEqual([0x63, 0x61, 0x66, 0xe9, 0x0a]);
          expect(result).toBe('caf\uDCE9\n');
        });
      });
    });
  });

  describe('clearSquashMsg', () => {
    describe('Given a written SQUASH_MSG', () => {
      describe('When clearSquashMsg is called', () => {
        it('Then the draft is gone', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await init(ctx);
          await writeSquashMsg(ctx, 'draft');

          // Act
          await clearSquashMsg(ctx);

          // Assert
          expect(await readSquashMsg(ctx)).toBeUndefined();
        });
      });
    });

    describe('Given no SQUASH_MSG', () => {
      describe('When clearSquashMsg is called', () => {
        it('Then it resolves and leaves none', async () => {
          // Arrange
          const ctx = createMemoryContext();
          await init(ctx);

          // Act
          await clearSquashMsg(ctx);

          // Assert
          expect(await readSquashMsg(ctx)).toBeUndefined();
        });
      });
    });
  });
});
