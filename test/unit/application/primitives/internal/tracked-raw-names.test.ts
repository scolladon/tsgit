import { describe, expect, it } from 'vitest';
import { createMemoryContext } from '../../../../../src/adapters/memory/memory-adapter.js';
import { createTrackedRawProbe } from '../../../../../src/application/primitives/internal/tracked-raw-names.js';
import type { IndexEntry } from '../../../../../src/domain/git-index/index.js';
import { indexPathOfEscaped } from '../../../../../src/domain/git-index/index-path-key.js';
import type { FilePath } from '../../../../../src/domain/objects/object-id.js';
import { readingRawAsDecoded } from '../fixtures.js';

const trackedRaw = indexPathOfEscaped('d/f\uDCE9' as FilePath) as IndexEntry;

describe('createTrackedRawProbe', () => {
  describe('Given a file system that reads a raw name as its U+FFFD spelling, which a real file has', () => {
    describe('When a directory that tracks the raw name is asked about', () => {
      it('Then it holds no tracked raw file', async () => {
        // Arrange
        const ctx = createMemoryContext();
        await ctx.fs.writeUtf8(`${ctx.layout.workDir}/d/f\uFFFD`, 'real');
        const decoding = readingRawAsDecoded(ctx);
        const workdir = ctx.layout.workDir as string;
        const sut = createTrackedRawProbe;

        // Act
        const result = await sut(decoding, workdir, async () => [trackedRaw])(`${workdir}/d`);

        // Assert
        expect(result).toBe(false);
      });
    });
  });
});
